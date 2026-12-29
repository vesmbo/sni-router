#!/usr/bin/env node
import { main } from '../src/cli.mjs'

main(process.argv.slice(2)).catch((err) => {
  console.error(`sni-router: ${err?.message || err}`)
  if (process.env.SNI_ROUTER_DEBUG) console.error(err?.stack || err)
  process.exit(1)
})
