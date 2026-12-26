import QtQuick
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui

BarWidget {
  id: root
  moduleName: "alex.snirouter"

  readonly property string apiBase: Quickshell.env("SNI_ROUTER_API_BASE") || "http://127.0.0.1:8765"
  readonly property string homeDir: Quickshell.env("HOME") || ""
  readonly property string configDir: (Quickshell.env("XDG_CONFIG_HOME") || (root.homeDir + "/.config")) + "/sni-router"
  readonly property string projectDir: Quickshell.env("SNI_ROUTER_PROJECT_DIR") || (root.homeDir + "/opencode_workflow/sni-router")

  readonly property color popupText: Commons.Color.popups.text
  readonly property color popupDim: Qt.darker(root.popupText, 1.6)
  readonly property color accent: Commons.Color.accent
  readonly property color hoverFill: Style.hoverFillFor(root.popupText, root.accent)
  readonly property color selectedFill: Style.selectedFillFor(root.popupText, root.accent)

  property bool popupOpen: false
  property bool daemonUp: false
  property var daemonStatus: null
  property string message: ""
  property bool messageError: false

  property string busyDomain: ""
  property string busyMode: ""

  property bool testing: false
  property bool applying: false
  property var lastTest: null

  readonly property bool bypassReady: root.daemonUp && root.daemonStatus && root.daemonStatus.ciadpi && root.daemonStatus.ciadpi.listening
  readonly property string tooltip: {
    if (!root.daemonUp) return strings.t("tooltip.stopped")
    if (!root.bypassReady) return strings.t("tooltip.degraded")
    return strings.t("tooltip.running")
  }

  readonly property var domains: root.daemonStatus && root.daemonStatus.domains ? root.daemonStatus.domains : []
  readonly property int visibleDomainRows: Math.min(root.domains.length, 4)
  readonly property real domainListHeight: root.visibleDomainRows > 0
    ? root.visibleDomainRows * Style.space(64) + Math.max(0, root.visibleDomainRows - 1) * Style.space(4)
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
  readonly property string bestSummary: root.buildBestSummary()
  readonly property string testTime: root.buildTestTime()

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

  function loadTest(raw) {
    try {
      var data = JSON.parse(String(raw || "null"))
      if (!data || !Array.isArray(data.results)) return
      if (data.results.length > 20) data.results = data.results.slice(0, 20)
      root.lastTest = data
    } catch (e) {}
  }

  function responseError(outText, errText) {
    try {
      var obj = JSON.parse(String(outText || ""))
      if (obj && obj.error) return String(obj.error).slice(0, 300)
    } catch (e) {}
    var text = String(errText || outText || strings.t("error.failed")).trim()
    return text.slice(0, 300)
  }

  function matchesSuffix(domain, suffix) {
    var d = String(domain || "").toLowerCase()
    var s = String(suffix || "").toLowerCase()
    if (!d || !s) return false
    return d === s || d.endsWith("." + s)
  }

  function manualMode(domain) {
    var settings = root.daemonStatus && root.daemonStatus.settings ? root.daemonStatus.settings : null
    if (!settings) return "auto"
    var bypass = settings.bypassDomains || []
    for (var i = 0; i < bypass.length; i++) {
      if (root.matchesSuffix(domain, bypass[i])) return "bypass"
    }
    var direct = settings.directDomains || []
    for (var j = 0; j < direct.length; j++) {
      if (root.matchesSuffix(domain, direct[j])) return "direct"
    }
    return "auto"
  }

  function reasonText(reason) {
    var r = String(reason || "")
    if (r === "auto-direct") return strings.t("reason.autoDirect")
    if (r === "cache:direct" || r === "auto-direct") return strings.t("reason.direct")
    if (r === "cache:bypass") return strings.t("reason.bypass")
    if (r === "fallback-direct-failed") return strings.t("reason.fallback")
    if (r.indexOf("config-bypass") === 0) return strings.t("reason.manualBypass")
    if (r.indexOf("config-direct") === 0) return strings.t("reason.manualDirect")
    if (r === "bypass-failed-direct-ok") return strings.t("reason.bypassFailed")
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

  function buildBestSummary() {
    var data = root.lastTest
    if (!data) return ""
    if (!data.best) return strings.t("tests.noBest")
    var name = data.best && data.best.strategy && data.best.strategy.name
      ? String(data.best.strategy.name).slice(0, 60) : "?"
    var pct = Number(data.best.successPercentage || 0).toFixed(1)
    return strings.t("tests.best").arg(name).arg(pct)
  }

  function buildTestTime() {
    var raw = root.lastTest && root.lastTest.timestamp ? String(root.lastTest.timestamp) : ""
    if (!raw) return "—"
    return raw.replace("T", " ").slice(0, 19)
  }

  function testRowText(entry) {
    if (!entry) return ""
    var name = entry.strategy && entry.strategy.name ? String(entry.strategy.name).slice(0, 46) : "?"
    var count = Number(entry.successCount || 0)
    var total = Number(entry.total || 0)
    var pct = Number(entry.successPercentage || 0).toFixed(1)
    var ms = entry.medianTlsMs === null || entry.medianTlsMs === undefined
      ? "—" : String(Math.round(Number(entry.medianTlsMs)))
    return strings.t("tests.row").arg(name).arg(String(count)).arg(String(total)).arg(pct).arg(ms)
  }

  function setMode(domain, mode) {
    if (!root.daemonUp || root.busyDomain !== "") return
    root.message = ""
    root.messageError = false
    root.busyDomain = domain
    root.busyMode = mode
    modeProcess.command = [
      "curl", "-sS", "--fail-with-body", "--max-time", "5",
      "-X", "POST", root.apiBase + "/mode",
      "-H", "Content-Type: application/json",
      "-d", JSON.stringify({ domain: domain, mode: mode })
    ]
    modeProcess.running = true
  }

  function applyBest() {
    if (!root.lastTest || !root.lastTest.best || !root.lastTest.best.strategy || root.applying || root.testing) return
    var name = String(root.lastTest.best.strategy.name || "")
    if (!name) return
    root.applying = true
    root.message = ""
    root.messageError = false
    strategyProcess.command = [
      "curl", "-sS", "--fail-with-body", "--max-time", "12",
      "-X", "POST", root.apiBase + "/strategy",
      "-H", "Content-Type: application/json",
      "-d", JSON.stringify({ name: name })
    ]
    strategyProcess.running = true
  }

  function runTest() {
    if (root.testing) return
    root.testing = true
    root.message = ""
    root.messageError = false
    testProcess.running = true
  }

  onPopupOpenChanged: {
    if (popupOpen) {
      message = ""
      messageError = false
      refresh()
      lastTestFile.reload()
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
            height: Style.space(64)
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

              Item {
                width: parent.width
                height: Style.space(22)

                Text {
                  anchors.left: parent.left
                  anchors.right: modesRow.left
                  anchors.rightMargin: Style.space(6)
                  anchors.verticalCenter: parent.verticalCenter
                  textFormat: Text.PlainText
                  text: root.rowDetail(domainRow.modelData)
                  color: root.popupDim
                  font.family: Style.font.family
                  font.pixelSize: Style.font.caption
                  elide: Text.ElideRight
                }

                Row {
                  id: modesRow
                  anchors.right: parent.right
                  anchors.verticalCenter: parent.verticalCenter
                  spacing: Style.space(4)

                  Repeater {
                    model: [
                      { key: "auto", label: strings.t("action.auto") },
                      { key: "direct", label: strings.t("action.direct") },
                      { key: "bypass", label: strings.t("action.bypass") }
                    ]

                    Button {
                      required property var modelData
                      text: String(modelData.label)
                      selected: root.manualMode(domainRow.modelData.domain) === String(modelData.key)
                      enabled: root.daemonUp && root.busyDomain === ""
                      fontFamily: Style.font.family
                      fontSize: Style.font.caption
                      horizontalPadding: Style.space(6)
                      verticalPadding: Style.space(2)
                      focusable: false
                      onClicked: root.setMode(domainRow.modelData.domain, String(modelData.key))
                    }
                  }
                }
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

        Row {
          width: parent.width
          spacing: Style.space(8)

          Text {
            textFormat: Text.PlainText
            text: strings.t("tests.title")
            color: root.popupText
            font.family: Style.font.family
            font.pixelSize: Style.font.subtitle
            font.bold: true
            width: parent.width - testButton.width - parent.spacing
            anchors.verticalCenter: parent.verticalCenter
          }

          Button {
            id: testButton
            text: root.testing ? strings.t("tests.running") : strings.t("tests.run")
            enabled: !root.testing && !root.applying
            fontFamily: Style.font.family
            fontSize: Style.font.bodySmall
            horizontalPadding: Style.space(8)
            verticalPadding: Style.space(3)
            focusable: false
            anchors.verticalCenter: parent.verticalCenter
            onClicked: root.runTest()
          }
        }

        Text {
          visible: root.testing
          textFormat: Text.PlainText
          text: strings.t("tests.running")
          color: root.accent
          font.family: Style.font.family
          font.pixelSize: Style.font.caption
          width: parent.width
          wrapMode: Text.WordWrap
        }

        Text {
          visible: !root.lastTest
          textFormat: Text.PlainText
          text: strings.t("tests.empty")
          color: root.popupDim
          font.family: Style.font.family
          font.pixelSize: Style.font.bodySmall
          width: parent.width
          wrapMode: Text.WordWrap
        }

        Column {
          visible: root.lastTest !== null
          width: parent.width
          spacing: Style.space(2)

          Text {
            textFormat: Text.PlainText
            text: root.bestSummary
            color: root.lastTest && root.lastTest.best ? root.accent : root.popupDim
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
            font.bold: true
            width: parent.width
            wrapMode: Text.WordWrap
          }

          Repeater {
            model: root.lastTest && root.lastTest.results ? root.lastTest.results.slice(0, 2) : []

            Text {
              required property var modelData
              textFormat: Text.PlainText
              text: root.testRowText(modelData)
              color: root.popupDim
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              width: parent.width
              elide: Text.ElideRight
            }
          }

          Row {
            width: parent.width
            spacing: Style.space(8)

            Button {
              id: applyButton
              visible: root.lastTest !== null && root.lastTest.best !== null
              text: root.applying ? strings.t("tests.applying") : strings.t("tests.applyBest")
              enabled: root.daemonUp && !root.applying && !root.testing
              fontFamily: Style.font.family
              fontSize: Style.font.bodySmall
              horizontalPadding: Style.space(8)
              verticalPadding: Style.space(3)
              focusable: false
              onClicked: root.applyBest()
            }

            Text {
              textFormat: Text.PlainText
              text: strings.t("tests.last").arg(root.testTime)
              color: root.popupDim
              font.family: Style.font.family
              font.pixelSize: Style.font.caption
              width: parent.width - applyButton.width - parent.spacing
              anchors.verticalCenter: parent.verticalCenter
              elide: Text.ElideRight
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
    id: modeProcess
    running: false
    command: []

    stdout: StdioCollector {
      id: modeOutput
      waitForEnd: true
    }

    stderr: StdioCollector {
      id: modeError
      waitForEnd: true
    }

    onExited: function(exitCode) {
      if (exitCode !== 0) {
        root.message = root.responseError(modeOutput.text, modeError.text)
        root.messageError = true
      } else {
        root.message = ""
        root.messageError = false
      }
      root.busyDomain = ""
      root.busyMode = ""
      root.refresh()
    }
  }

  Process {
    id: strategyProcess
    running: false
    command: []

    stdout: StdioCollector {
      id: strategyOutput
      waitForEnd: true
    }

    stderr: StdioCollector {
      id: strategyError
      waitForEnd: true
    }

    onExited: function(exitCode) {
      root.applying = false
      if (exitCode !== 0) {
        root.message = root.responseError(strategyOutput.text, strategyError.text)
        root.messageError = true
      } else {
        var name = root.lastTest && root.lastTest.best && root.lastTest.best.strategy
          ? String(root.lastTest.best.strategy.name) : "?"
        root.message = strings.t("tests.applied").arg(name)
        root.messageError = false
      }
      root.refresh()
    }
  }

  Process {
    id: testProcess
    running: false
    command: [
      "/usr/bin/node", root.projectDir + "/bin/sni-router.mjs", "test",
      "--group", "youtube", "--json", "--timeout", "3", "--delay", "300"
    ]

    stdout: StdioCollector {
      id: testOutput
      waitForEnd: true
    }

    stderr: StdioCollector {
      id: testError
      waitForEnd: true
    }

    onExited: function(exitCode) {
      root.testing = false
      if (exitCode !== 0) {
        root.message = root.responseError(testOutput.text, testError.text)
        root.messageError = true
      } else {
        root.loadTest(testOutput.text)
        root.message = ""
        root.messageError = false
      }
    }
  }

  FileView {
    id: lastTestFile
    path: root.configDir + "/last-test.json"
    watchChanges: true
    printErrors: false
    onLoaded: root.loadTest(text())
    onLoadFailed: root.lastTest = null
    onFileChanged: reload()
  }

  Timer {
    interval: root.popupOpen ? 3000 : 15000
    running: true
    repeat: true
    triggeredOnStart: true
    onTriggered: root.refresh()
  }
}
