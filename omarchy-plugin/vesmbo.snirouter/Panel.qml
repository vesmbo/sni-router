import QtQuick
import Quickshell
import Quickshell.Io
import qs.Commons as Commons
import qs.Ui

BarWidget {
  id: root
  moduleName: "vesmbo.snirouter"

  readonly property string apiBase: Quickshell.env("SNI_ROUTER_API_BASE") || "http://127.0.0.1:8765"
  readonly property color popupText: Commons.Color.popups.text
  readonly property color popupDim: Qt.darker(root.popupText, 1.6)
  readonly property color accent: Commons.Color.accent
  readonly property color hoverFill: Style.hoverFillFor(root.popupText, root.accent)

  property bool popupOpen: false
  property bool daemonUp: false
  property var daemonStatus: null
  property string message: ""
  property bool messageError: false

  property bool adding: false
  property string addTarget: ""

  readonly property bool bypassReady: root.daemonUp && root.daemonStatus && root.daemonStatus.ciadpi && root.daemonStatus.ciadpi.listening
  readonly property string tooltip: {
    if (!root.daemonUp) return strings.t("tooltip.stopped")
    if (!root.bypassReady) return strings.t("tooltip.degraded")
    return strings.t("tooltip.running")
  }

  readonly property var domains: root.daemonStatus && root.daemonStatus.domains ? root.daemonStatus.domains : []
  readonly property int visibleDomainRows: Math.min(root.domains.length, 4)
  readonly property real domainListHeight: root.visibleDomainRows > 0
    ? root.visibleDomainRows * Style.space(50) + Math.max(0, root.visibleDomainRows - 1) * Style.space(4)
    : 0

  readonly property var statModel: {
    var s = root.daemonStatus && root.daemonStatus.stats ? root.daemonStatus.stats : {}
    return [
      { label: strings.t("stats.direct"), value: String(Number(s.direct || 0)) },
      { label: strings.t("stats.bypass"), value: String(Number(s.bypass || 0)) },
      { label: strings.t("stats.fallbacks"), value: String(Number(s.fallbacks || 0)) },
      { label: strings.t("stats.errors"), value: String(Number(s.errors || 0)) },
      { label: strings.t("stats.active"), value: String(Number(s.active || 0)) }
    ]
  }

  readonly property string profileArgsText: {
    var p = root.daemonStatus && root.daemonStatus.settings && root.daemonStatus.settings.byedpiProfileArgs
      ? root.daemonStatus.settings.byedpiProfileArgs : []
    return p.join(" ")
  }

  readonly property string ciadpiText: root.buildCiadpiText()
  readonly property string antizapretText: root.buildAntizapretText()

  Commons.Translations {
    id: strings
    directory: Qt.resolvedUrl("i18n")
  }

  function close() {
    popupOpen = false
  }

  function refresh() {
    if (statusProcess.running) return
    statusProcess.running = true
  }

  function parseStatus(raw) {
    try {
      var data = JSON.parse(String(raw || ""))
      if (!data || typeof data !== "object") return
      root.daemonStatus = data
      root.daemonUp = true
    } catch (e) {
      root.daemonStatus = null
      root.daemonUp = false
    }
  }

  function responseError(outText, errText) {
    try {
      var obj = JSON.parse(String(outText || ""))
      if (obj && obj.error) return String(obj.error).slice(0, 300)
    } catch (e) {}
    var text = String(errText || outText || strings.t("error.failed")).trim()
    return text.slice(0, 300)
  }

  function reasonText(reason) {
    var r = String(reason || "")
    if (r === "auto-direct") return strings.t("reason.autoDirect")
    if (r === "cache:direct" || r === "direct" || r === "auto") return strings.t("reason.direct")
    if (r === "cache:bypass" || r === "bypass") return strings.t("reason.bypass")
    if (r === "cache:antizapret" || r === "antizapret") return strings.t("reason.antizapret")
    if (r.indexOf("config-bypass") === 0) return strings.t("reason.manualBypass")
    if (r.indexOf("config-direct") === 0) return strings.t("reason.manualDirect")
    if (r.indexOf("config-antizapret") === 0) return strings.t("reason.manualAntizapret")
    if (r === "fallback-direct-bypass-failed") return strings.t("reason.antizapretFallback")
    if (r === "bypass-failed" || r === "bypass-failed-direct-ok" || r === "antizapret-failed-bypass-ok") return strings.t("reason.bypassFailed")
    if (r === "antizapret-failed" || r === "antizapret-failed-direct-ok") return strings.t("reason.antizapretFailed")
    if (r === "fallback" || r === "fallback-direct-failed" || r.slice(-9) === "-fallback") return strings.t("reason.fallback")
    return r
  }

  function latencyText(entry) {
    if (!entry) return "—"
    if (entry.probeMs !== undefined && entry.probeMs !== null) return strings.t("time.ms").arg(Math.round(Number(entry.probeMs)))
    if (entry.connectMs !== undefined && entry.connectMs !== null) return strings.t("time.ms").arg(Math.round(Number(entry.connectMs)))
    return "—"
  }

  function ttlMinutes(entry) {
    if (!entry || !entry.expiresAt) return null
    var ts = Date.parse(entry.expiresAt)
    if (!isFinite(ts)) return null
    return Math.max(0, Math.ceil((ts - Date.now()) / 60000))
  }

  function rowDetail(entry) {
    var parts = []
    var reason = root.reasonText(entry.reason)
    if (reason) parts.push(reason)
    parts.push(root.latencyText(entry))
    var ttl = root.ttlMinutes(entry)
    if (ttl !== null) parts.push(strings.t("domains.ttl").arg(ttl))
    return parts.join(" · ")
  }

  function buildCiadpiText() {
    var ci = root.daemonStatus && root.daemonStatus.ciadpi ? root.daemonStatus.ciadpi : null
    if (!ci) return ""
    var parts = [String(ci.upstream || "")]
    parts.push(ci.listening ? strings.t("ciadpi.listening") : strings.t("ciadpi.stopped"))
    if (ci.pid) parts.push("pid " + String(ci.pid))
    parts.push(ci.managed ? strings.t("ciadpi.managed") : strings.t("ciadpi.external"))
    return strings.t("info.ciadpi") + ": " + parts.join(" · ")
  }

  function buildAntizapretText() {
    var az = root.daemonStatus && root.daemonStatus.antizapret ? root.daemonStatus.antizapret : null
    if (!az) return ""
    var parts = []
    parts.push(az.enabled ? strings.t("antizapret.enabled") : strings.t("antizapret.disabled"))
    parts.push(strings.t("antizapret.proxies").arg(String(Number(az.proxyCount || 0))))
    var stats = root.daemonStatus && root.daemonStatus.stats ? root.daemonStatus.stats : null
    if (stats) parts.push(strings.t("antizapret.routes").arg(String(Number(stats.antizapret || 0))))
    if (az.lastRefreshAt) {
      parts.push(strings.t("antizapret.refreshed").arg(String(az.lastRefreshAt).replace("T", " ").slice(0, 19)))
    }
    if (az.lastError) parts.push(strings.t("antizapret.error").arg(String(az.lastError).slice(0, 60)))
    return strings.t("info.antizapret") + ": " + parts.join(" · ")
  }

  function routeText(entry) {
    if (!entry) return ""
    var detail = entry.route ? String(entry.route) : strings.t("add.noRoute")
    if (entry.strategy) detail += " · " + String(entry.strategy)
    if (entry.verified === false && entry.error) detail += " — " + String(entry.error).slice(0, 80)
    return String(entry.domain || "?") + " → " + detail
  }

  function formatAddResult(data) {
    if (!data) return strings.t("add.failed")
    if (!data.ok) return data.error ? String(data.error) : strings.t("add.failed")
    var lines = []
    var rootLine = data.rootAdded
      ? strings.t("add.rootAdded").arg(String(data.domain || ""))
      : strings.t("add.rootExists").arg(String(data.domain || ""))
    if (data.rootProbe && data.rootProbe.ok) {
      rootLine += " · HTTP " + String(data.rootProbe.status) + " · " + String(data.rootProbe.ms) + " ms"
    }
    lines.push(rootLine)
    if (data.scanError) lines.push(strings.t("add.scanError").arg(String(data.scanError)))
    var routes = Array.isArray(data.routes) ? data.routes : []
    for (var i = 0; i < Math.min(routes.length, 6); i++) lines.push(root.routeText(routes[i]))
    if (routes.length > 6) lines.push(strings.t("add.moreRoutes").arg(String(routes.length - 6)))
    return lines.join("\n")
  }

  function addResultHasFailure(data) {
    if (!data || !data.ok || data.scanError) return true
    var routes = Array.isArray(data.routes) ? data.routes : []
    for (var i = 0; i < routes.length; i++) {
      if (routes[i] && routes[i].verified === false) return true
    }
    return false
  }

  function submitAdd() {
    if (root.adding) return
    var value = String(root.addTarget || "").trim()
    if (!value) {
      root.message = strings.t("add.placeholder")
      root.messageError = true
      return
    }
    root.adding = true
    root.message = ""
    root.messageError = false
    addProcess.command = [
      "curl", "-sS", "--fail-with-body", "--max-time", "90",
      "-X", "POST", root.apiBase + "/antizapret/add",
      "-H", "Content-Type: application/json",
      "-d", JSON.stringify({ target: value, scan: true })
    ]
    addProcess.running = true
  }

  onPopupOpenChanged: {
    if (popupOpen) {
      message = ""
      messageError = false
      refresh()
    }
  }

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  BarIconButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    text: "\u{F1087}"
    slotSize: Style.bar.statusSlot
    active: root.daemonUp
    useActiveColor: true
    tooltipText: root.tooltip
    onPressed: function(buttonCode) {
      if (buttonCode === Qt.LeftButton) {
        root.popupOpen = !root.popupOpen
      } else if (buttonCode === Qt.RightButton) {
        root.refresh()
      }
    }
  }

  PopupCard {
    id: popup
    anchorItem: root
    bar: root.bar
    owner: root
    open: root.popupOpen
    contentWidth: popup.fittedContentWidth(Style.space(430))
    contentHeight: popup.fittedContentHeight(column.implicitHeight, Style.space(760))

    Column {
      id: column
      anchors.fill: parent
      spacing: Style.space(8)

      Row {
        width: parent.width
        spacing: Style.space(8)

        Column {
          width: parent.width - statusText.width - refreshButton.width - parent.spacing * 2
          spacing: Style.space(1)

          Text {
            textFormat: Text.PlainText
            text: strings.t("title")
            color: root.popupText
            font.family: Style.font.family
            font.pixelSize: Style.font.subtitle
            font.bold: true
            width: parent.width
            elide: Text.ElideRight
          }

          Text {
            visible: root.daemonUp && root.daemonStatus && root.daemonStatus.version
            textFormat: Text.PlainText
            text: root.daemonStatus && root.daemonStatus.version ? "v" + String(root.daemonStatus.version) : ""
            color: root.popupDim
            font.family: Style.font.family
            font.pixelSize: Style.font.caption
            width: parent.width
            elide: Text.ElideRight
          }
        }

        Text {
          id: statusText
          textFormat: Text.PlainText
          text: root.daemonUp ? strings.t("status.running") : strings.t("status.stopped")
          color: root.daemonUp ? root.accent : root.popupDim
          font.family: Style.font.family
          font.pixelSize: Style.font.body
          anchors.verticalCenter: parent.verticalCenter
        }

        Button {
          id: refreshButton
          text: strings.t("action.refresh")
          fontFamily: Style.font.family
          fontSize: Style.font.bodySmall
          horizontalPadding: Style.space(8)
          verticalPadding: Style.space(3)
          focusable: false
          anchors.verticalCenter: parent.verticalCenter
          onClicked: root.refresh()
        }
      }

      Text {
        visible: !root.daemonUp
        textFormat: Text.PlainText
        text: strings.t("status.daemonHelp")
        color: root.popupDim
        font.family: Style.font.family
        font.pixelSize: Style.font.body
        width: parent.width
        wrapMode: Text.WordWrap
      }

      Column {
        visible: root.daemonUp
        width: parent.width
        spacing: Style.space(8)

        Row {
          id: statsRow
          width: parent.width
          spacing: Style.space(6)

          Repeater {
            model: root.statModel

            Rectangle {
              id: statBox
              required property var modelData
              width: (statsRow.width - statsRow.spacing * 4) / 5
              height: Style.space(42)
              radius: Style.space(8)
              color: root.hoverFill

              Column {
                anchors.centerIn: parent
                spacing: Style.space(1)

                Text {
                  textFormat: Text.PlainText
                  text: String(statBox.modelData.value)
                  color: root.popupText
                  font.family: Style.font.family
                  font.pixelSize: Style.font.subtitle
                  font.bold: true
                  anchors.horizontalCenter: parent.horizontalCenter
                }

                Text {
                  textFormat: Text.PlainText
                  text: String(statBox.modelData.label)
                  color: root.popupDim
                  font.family: Style.font.family
                  font.pixelSize: Style.font.caption
                  anchors.horizontalCenter: parent.horizontalCenter
                }
              }
            }
          }
        }

        Text {
          textFormat: Text.PlainText
          text: root.ciadpiText
          color: root.popupDim
          font.family: Style.font.family
          font.pixelSize: Style.font.bodySmall
          width: parent.width
          elide: Text.ElideRight
        }

        Text {
          visible: root.antizapretText !== ""
          textFormat: Text.PlainText
          text: root.antizapretText
          color: root.popupDim
          font.family: Style.font.family
          font.pixelSize: Style.font.bodySmall
          width: parent.width
          elide: Text.ElideRight
        }

        Text {
          textFormat: Text.PlainText
          text: strings.t("info.profile") + ": " + root.profileArgsText
          color: root.popupDim
          font.family: Style.font.family
          font.pixelSize: Style.font.bodySmall
          width: parent.width
          elide: Text.ElideRight
        }

        Rectangle {
          width: parent.width
          height: 1
          color: Commons.Color.popups.border
          opacity: 0.35
        }

        Text {
          textFormat: Text.PlainText
          text: strings.t("domains.title").arg(String(root.domains.length))
          color: root.popupText
          font.family: Style.font.family
          font.pixelSize: Style.font.subtitle
          font.bold: true
          width: parent.width
        }

        Text {
          visible: root.domains.length === 0
          textFormat: Text.PlainText
          text: strings.t("domains.empty")
          color: root.popupDim
          font.family: Style.font.family
          font.pixelSize: Style.font.body
          width: parent.width
          wrapMode: Text.WordWrap
        }

        ListView {
          id: domainsList
          visible: root.domains.length > 0
          width: parent.width
          height: root.domainListHeight
          spacing: Style.space(4)
          clip: true
          interactive: contentHeight > height
          boundsBehavior: Flickable.StopAtBounds
          model: root.domains

          delegate: Rectangle {
            id: domainRow
            required property var modelData

            HoverHandler {
              id: rowHover
            }

            width: domainsList.width
            height: Style.space(50)
            radius: Style.space(8)
            color: rowHover.hovered ? root.hoverFill : "transparent"

            Column {
              anchors.left: parent.left
              anchors.right: parent.right
              anchors.leftMargin: Style.space(10)
              anchors.rightMargin: Style.space(10)
              anchors.verticalCenter: parent.verticalCenter
              spacing: Style.space(5)

              Text {
                textFormat: Text.PlainText
                text: String(domainRow.modelData.domain || "")
                color: root.popupText
                font.family: Style.font.family
                font.pixelSize: Style.font.body
                font.bold: true
                width: parent.width
                elide: Text.ElideRight
              }

              Text {
                width: parent.width
                textFormat: Text.PlainText
                text: root.rowDetail(domainRow.modelData)
                color: root.popupDim
                font.family: Style.font.family
                font.pixelSize: Style.font.caption
                elide: Text.ElideRight
              }
            }
          }
        }

        Rectangle {
          width: parent.width
          height: 1
          color: Commons.Color.popups.border
          opacity: 0.35
        }

        Column {
          width: parent.width
          spacing: Style.space(6)

          Text {
            textFormat: Text.PlainText
            text: strings.t("add.title")
            color: root.popupText
            font.family: Style.font.family
            font.pixelSize: Style.font.subtitle
            font.bold: true
            width: parent.width
          }

          Row {
            width: parent.width
            spacing: Style.space(8)

            TextField {
              id: addField
              width: parent.width - addButton.width - parent.spacing
              anchors.verticalCenter: parent.verticalCenter
              placeholderText: strings.t("add.placeholder")
              foreground: root.popupText
              accent: root.accent
              font.pixelSize: Style.font.bodySmall
              verticalPadding: Style.space(4)
              enabled: root.daemonUp && !root.adding
              onTextEdited: root.addTarget = text
              Keys.onReturnPressed: function(event) {
                root.submitAdd()
                event.accepted = true
              }
              Keys.onEnterPressed: function(event) {
                root.submitAdd()
                event.accepted = true
              }
              Keys.onEscapePressed: function(event) {
                focus = false
                event.accepted = true
              }
            }

            Button {
              id: addButton
              text: root.adding ? strings.t("add.running") : strings.t("add.action")
              enabled: root.daemonUp && !root.adding
              fontFamily: Style.font.family
              fontSize: Style.font.bodySmall
              horizontalPadding: Style.space(8)
              verticalPadding: Style.space(3)
              focusable: false
              anchors.verticalCenter: parent.verticalCenter
              onClicked: root.submitAdd()
            }
          }
        }
      }

      Text {
        visible: root.message !== ""
        textFormat: Text.PlainText
        text: root.message
        color: root.messageError ? Commons.Color.urgent : root.accent
        font.family: Style.font.family
        font.pixelSize: Style.font.bodySmall
        width: parent.width
        wrapMode: Text.WordWrap
      }
    }
  }

  Process {
    id: statusProcess
    running: false
    command: ["curl", "-fsS", "--max-time", "2", root.apiBase + "/status"]

    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: root.parseStatus(text)
    }

    stderr: StdioCollector {
      id: statusError
      waitForEnd: true
    }

    onExited: function(exitCode) {
      if (exitCode !== 0) {
        root.daemonUp = false
        root.daemonStatus = null
      }
    }
  }

  Process {
    id: addProcess
    running: false
    command: []

    stdout: StdioCollector {
      id: addOutput
      waitForEnd: true
    }

    stderr: StdioCollector {
      id: addError
      waitForEnd: true
    }

    onExited: function(exitCode) {
      root.adding = false
      var data = null
      try {
        data = JSON.parse(String(addOutput.text || ""))
      } catch (e) {}
      if (!data) {
        root.message = root.responseError(addOutput.text, addError.text)
        root.messageError = true
        root.refresh()
        return
      }
      root.message = root.formatAddResult(data)
      root.messageError = root.addResultHasFailure(data)
      if (data.ok) {
        root.addTarget = ""
        addField.text = ""
      }
      root.refresh()
    }
  }

  Timer {
    interval: root.popupOpen ? 3000 : 15000
    running: true
    repeat: true
    triggeredOnStart: true
    onTriggered: root.refresh()
  }
}
