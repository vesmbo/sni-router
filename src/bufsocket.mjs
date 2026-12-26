export class RouterTimeoutError extends Error {
  constructor(ms) {
    super(`таймаут ${ms} мс`)
    this.name = 'RouterTimeoutError'
    this.isTimeout = true
  }
}

export class RouterEofError extends Error {
  constructor(message = 'соединение закрыто') {
    super(message)
    this.name = 'RouterEofError'
    this.isEof = true
  }
}

/**
 * Обёртка над net.Socket: накапливает входящие данные, умеет читать
 * точное количество байт и возвращать неиспользованный остаток.
 */
export class BufferedSocketReader {
  constructor(socket) {
    this.socket = socket
    this.buf = Buffer.alloc(0)
    this.ended = false
    this.closed = false
    this.error = null
    this.waiters = []
    this.detached = false
    this._onData = (chunk) => {
      if (this.detached) return
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
      this._notify()
    }
    this._onEnd = () => {
      this.ended = true
      this._notify()
    }
    this._onError = (err) => {
      this.error = err
      this._notify()
    }
    this._onClose = () => {
      this.closed = true
      this.ended = true
      this._notify()
    }
    socket.on('data', this._onData)
    socket.on('end', this._onEnd)
    socket.on('error', this._onError)
    socket.on('close', this._onClose)
  }

  _notify() {
    const waiters = this.waiters
    this.waiters = []
    for (const wake of waiters) wake()
  }

  _waitChange(timeoutMs) {
    return new Promise((resolve, reject) => {
      let timer = null
      let done = false
      const wake = () => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        resolve()
      }
      this.waiters.push(wake)
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (done) return
          done = true
          const idx = this.waiters.indexOf(wake)
          if (idx >= 0) this.waiters.splice(idx, 1)
          reject(new RouterTimeoutError(timeoutMs))
        }, Math.max(1, timeoutMs))
      }
    })
  }

  _take(n) {
    const out = Buffer.from(this.buf.subarray(0, n))
    this.buf = this.buf.subarray(n)
    return out
  }

  async readExact(n, timeoutMs) {
    const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs
    while (this.buf.length < n) {
      if (this.error) throw this.error
      if (this.ended || this.closed) throw new RouterEofError('соединение закрыто до получения данных')
      const remain = deadline === Infinity ? undefined : deadline - Date.now()
      if (remain !== undefined && remain <= 0) throw new RouterTimeoutError(timeoutMs)
      await this._waitChange(remain)
    }
    return this._take(n)
  }

  async readSome(minBytes = 1, timeoutMs) {
    const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs
    while (this.buf.length < minBytes) {
      if (this.error) throw this.error
      if (this.ended || this.closed) throw new RouterEofError('соединение закрыто без ответа')
      const remain = deadline === Infinity ? undefined : deadline - Date.now()
      if (remain !== undefined && remain <= 0) throw new RouterTimeoutError(timeoutMs)
      await this._waitChange(remain)
    }
    const out = Buffer.from(this.buf)
    this.buf = Buffer.alloc(0)
    return out
  }

  /**
   * Ждёт, пока predicate(buf) не вернёт done:true, либо таймаута/EOF/лимита.
   * Не бросает на таймаут/EOF: возвращает info с соответствующими флагами.
   */
  async collectUntil(predicate, { timeoutMs, maxBytes = 65536 } = {}) {
    const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs
    while (true) {
      let info
      try {
        info = predicate(this.buf)
      } catch (err) {
        info = { done: true, error: err.message }
      }
      if (info?.done) {
        const buffer = this.takeBuffer()
        return { info, buffer }
      }
      if (this.buf.length >= maxBytes) {
        const buffer = this.takeBuffer()
        return { info: { ...(info || {}), done: true, error: 'initial-buffer-limit', tooLarge: true }, buffer }
      }
      if (this.error) {
        const buffer = this.takeBuffer()
        return { info: { ...(info || {}), done: true, error: `socket-error: ${this.error.code || this.error.message}`, socketError: this.error }, buffer }
      }
      if (this.ended || this.closed) {
        const buffer = this.takeBuffer()
        return { info: { ...(info || {}), done: true, error: 'eof-before-initial', eof: true }, buffer }
      }
      const remain = deadline === Infinity ? undefined : deadline - Date.now()
      if (remain !== undefined && remain <= 0) {
        const buffer = this.takeBuffer()
        return { info: { ...(info || {}), done: true, error: 'initial-timeout', timeout: true }, buffer }
      }
      try {
        await this._waitChange(remain)
      } catch (err) {
        if (err?.isTimeout) {
          const buffer = this.takeBuffer()
          return { info: { ...(info || {}), done: true, error: 'initial-timeout', timeout: true }, buffer }
        }
        throw err
      }
    }
  }

  takeBuffer() {
    const out = Buffer.from(this.buf)
    this.buf = Buffer.alloc(0)
    return out
  }

  /**
   * Снимает слушатели, ставит сокет на паузу и возвращает накопленный остаток.
   */
  detach() {
    if (this.detached) return this.takeBuffer()
    this.detached = true
    const out = this.takeBuffer()
    const s = this.socket
    s.removeListener('data', this._onData)
    s.removeListener('end', this._onEnd)
    s.removeListener('error', this._onError)
    s.removeListener('close', this._onClose)
    s.pause()
    return out
  }
}
