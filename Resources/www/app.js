/* CPE数据看板 · App 内逻辑
 * 数据全部来自设备本机 ubus JSON-RPC（http://<host>/ubus），不经过任何服务器。
 */
(function () {
  "use strict";

  var $ = function (s) { return document.querySelector(s); };
  var $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };
  var GUEST = "00000000000000000000000000000000";

  var state = {
    host: "192.168.17.1",
    pass: "password",
    sid: "",
    timer: null,
    interval: 10000,
    busy: false,
    data: null,
    cell: null,
    lock: null,
    bands: [],
    reqId: 0
  };

  /* ---------------- 传输层：App 内走原生桥，浏览器走 fetch ---------------- */
  var NATIVE = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.cpeHost);
  var waits = {}, seq = 0;

  window.__cpeHostDone = function (id, ok, text) {
    var f = waits[id]; if (!f) return; delete waits[id];
    f(ok ? text : null);
  };

  // 对任意地址发一次请求（探测局域网里哪台设备活着时用）
  function rawFetch(addr, path, method, body) {
    if (NATIVE) {
      return new Promise(function (resolve) {
        var id = ++seq;
        waits[id] = resolve;
        window.webkit.messageHandlers.cpeHost.postMessage({
          id: id, host: addr, path: path, method: method || "GET", body: body || ""
        });
      });
    }
    var base = /^https?:\/\//i.test(addr) ? "" : "http://";
    var url = path.indexOf("http") === 0 ? path : (base + addr + path);
    var opt = { cache: "no-store" };
    if (method === "POST") { opt.method = "POST"; opt.headers = { "Content-Type": "application/json" }; opt.body = body; }
    return fetch(url, opt).then(function (r) { return r.text(); }).catch(function () { return null; });
  }

  function hostFetch(path, method, body) {
    return rawFetch(state.host, path, method, body);
  }

  function rpc(object, method, args, owner) {
    var body = JSON.stringify({
      jsonrpc: "2.0", id: ++state.reqId, method: "call",
      params: [owner || state.sid || GUEST, object, method, args || {}]
    });
    return hostFetch("/ubus", "POST", body).then(function (text) {
      if (!text) throw new Error("设备无响应，请确认已连上这台路由器的 Wi-Fi");
      var r;
      try { r = JSON.parse(text); } catch (e) { throw new Error("设备返回格式异常"); }
      if (r.error) {
        if (r.error.code === -32001) { state.sid = ""; throw new Error("登录已过期，请重新连接"); }
        if (r.error.code === -32002) throw new Error("当前账号无此操作权限");
        throw new Error(r.error.message || "设备接口调用失败");
      }
      var status = r.result ? r.result[0] : -1;
      var value = r.result ? r.result[1] : null;
      if (status !== 0) {
        if (object === "session" && method === "login") throw new Error("管理密码不正确");
        var msg = (value && value.error && value.error.message) || "设备接口暂时不可用";
        throw new Error(msg);
      }
      return value;
    });
  }

  function call(method, args) {
    return rpc("sios", method, args).then(function (v) {
      if (v && v.ok === false) throw new Error((v.error && v.error.message) || "操作未完成");
      return v && Object.prototype.hasOwnProperty.call(v, "data") ? v.data : v;
    });
  }

  /* ---------------- 面板转发（锁频 / 锁小区） ---------------- */
  function panelRead(method, args) {
    var a = { method: method }; if (args) for (var k in args) a[k] = args[k];
    return call("panel_read", a);
  }
  function panelControl(method, args) {
    return call("panel_control", { method: method, payload: JSON.stringify(args || {}) });
  }
  function panelJob(receipt, timeoutMs) {
    var deadline = Date.now() + (timeoutMs || 60000);
    return new Promise(function (resolve, reject) {
      (function tick() {
        if (Date.now() > deadline) return reject(new Error("等待设备结果超时，请刷新状态"));
        if (!receipt || !receipt.job) return reject(new Error("设备未返回操作回执"));
        panelRead("control_result", { job: receipt.job }).then(function (job) {
          if (job && job.state === "done") return resolve(job.result);
          if (job && job.state === "error") return reject(new Error((job.error && job.error.message) || "操作结果未确认"));
          setTimeout(tick, 450);
        }).catch(reject);
      })();
    });
  }
  function runPanel(method, args, timeoutMs) {
    return panelControl(method, args).then(function (r) { return panelJob(r, timeoutMs); });
  }

  /* ---------------- 工具函数 ---------------- */
  function fmtBytes(b) {
    if (b === null || b === undefined || isNaN(b)) return "—";
    b = Number(b); if (b < 1024) return b + " B";
    var u = ["KB", "MB", "GB", "TB"], i = -1;
    do { b /= 1024; i++; } while (b >= 1024 && i < 3);
    return (b >= 100 ? b.toFixed(0) : b.toFixed(1)) + " " + u[i];
  }
  function fmtUptime(s) {
    if (!s) return "—";
    s = Number(s);
    var d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
    if (d > 0) return d + " 天 " + h + " 小时";
    if (h > 0) return h + " 小时 " + m + " 分";
    return m + " 分钟";
  }
  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function pct(v, a, b) { return clamp((v - a) / (b - a) * 100, 0, 100); }
  function setText(sel, v) { var e = $(sel); if (e) e.textContent = (v === null || v === undefined || v === "" || v === "—") ? "—" : v; }
  function setVal(sel, v, unit) {
    var e = $(sel); if (!e) return;
    if (v === null || v === undefined || v === "" || v === "—") { e.innerHTML = "—<small>" + unit + "</small>"; return; }
    e.innerHTML = v + "<small>" + unit + "</small>";
  }
  function toast(msg) {
    var t = $("#toast"); t.textContent = msg; t.classList.add("on");
    clearTimeout(t._t); t._t = setTimeout(function () { t.classList.remove("on"); }, 2400);
  }
  function grade(sc) {
    if (sc >= 8) return { t: "优秀", c: "g" };
    if (sc >= 6) return { t: "良好", c: "g" };
    if (sc >= 4) return { t: "一般", c: "" };
    if (sc >= 2) return { t: "偏弱", c: "w" };
    return { t: "很差", c: "b" };
  }

  /* ---------------- 底部弹层 ---------------- */
  function openSheet(html) {
    var sheet = $("#sheet");
    sheet.innerHTML = '<div class="grab"></div>' + html;
    $("#sheetMask").classList.add("on");
    return sheet;
  }
  function closeSheet() { $("#sheetMask").classList.remove("on"); }
  $("#sheetMask").addEventListener("click", function (e) {
    if (e.target === this) closeSheet();
  });

  /* ---------------- 数据刷新 ---------------- */
  function refresh() {
    if (state.busy || !state.sid) return Promise.resolve();
    state.busy = true;
    $("#btnReload").classList.add("spin");
    return Promise.all([
      call("overview", { clients_only: "0" }).catch(function () { return null; }),
      call("cellular", { modem: "air6" }).catch(function () { return null; }),
      call("mobile_network_status").catch(function () { return null; }),
      call("aggregation").catch(function () { return null; }),
      call("device_identity").catch(function () { return null; }),
      rpc("network.interface", "dump", {}).catch(function () { return null; }),
      call("client_access").catch(function () { return null; })
    ]).then(function (res) {
      if (res[6]) applyPauseData(res[6]);
      if (res[0]) state.data = res[0];
      if (res[1]) state.cell = res[1];
      state.netdump = res[5];
      render(res[0], res[1], res[2], res[3], res[4], res[5]);
      try { autoAddWanV6(); } catch (e) { }
      $("#topDot").classList.remove("off");
      return res;
    }).catch(function (e) {
      $("#topDot").classList.add("off");
      toast(e.message || "刷新失败");
    }).then(function () {
      state.busy = false;
      $("#btnReload").classList.remove("spin");
    });
  }

  function serving(cellData) {
    var radio = (cellData && cellData.radio) || {};
    var list = radio.serving || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].role !== "neighbor") return list[i];
    }
    return list[0] || {};
  }

  function render(ov, cellData, mnet, agg, ident, netdump) {
    var radio = (cellData && cellData.radio) || (ov && ov.radio) || {};
    var s = serving(cellData) || {};
    var mdata = (ov && ov.radio) ? ov.radio : radio;
    var band = s.band || "";
    var gen = /n/i.test(band) ? "5G" : (band ? "4G" : "");
    var op = radio.operator || s.operator || "";

    setText("#topCarrier", op || "未注册");
    setText("#topGen", (gen ? gen + " · " : "") + (band || "—"));

    var rsrp = num(s.rsrp), sinr = num(s.sinr);
    var sc = 0;
    if (rsrp !== null) sc += pct(rsrp, -140, -80) / 20;
    if (sinr !== null) sc += pct(sinr, -10, 30) / 20;
    sc = Math.round(sc * 10) / 10;
    setText("#ovScore", rsrp === null && sinr === null ? "—" : sc.toFixed(1));
    var g = grade(sc), gb = $("#ovGrade");
    if (gb) { gb.textContent = g.t; gb.className = "badge " + g.c; }
    var bars = $("#ovBars").children;
    for (var i = 0; i < bars.length; i++) bars[i].className = (i < Math.round(sc)) ? "on" : "";

    var cars = (cellData && cellData.radio && cellData.radio.carriers) ||
               (ov && ov.radio && ov.radio.carriers) || radio.carriers || [];
    var bw = 0;
    for (var j = 0; j < cars.length; j++) bw += Number(cars[j].dlBandwidthMHz || 0);
    setText("#ovCa", cars.length > 1
      ? ("载波聚合 · " + cars.length + " CC · 下行 " + bw + " MHz")
      : (cars.length === 1 ? ("单载波 · 下行 " + bw + " MHz") : "—"));

    // 实时速率
    var live = (radio.diagnostic && radio.diagnostic.live) || {};
    var kbps = live.kbps || {};
    var dl = num(kbps.down) !== null ? num(kbps.down) / 1000 : null;
    var ul = num(kbps.up) !== null ? num(kbps.up) / 1000 : null;
    if (dl === null && live.nrthroughput) dl = num(live.nrthroughput.dl) / 1000;
    if (ul === null && live.nrthroughput) ul = num(live.nrthroughput.ul) / 1000;
    var rates = (ov && ov.system && ov.system.rates) || {};
    var dlBps = num(rates.downloadBytesPerSecond), ulBps = num(rates.uploadBytesPerSecond);
    if (dlBps !== null) dl = dlBps * 8 / 1e6;
    if (ulBps !== null) ul = ulBps * 8 / 1e6;
    setVal("#ovDl", dl === null ? "—" : dl.toFixed(dl >= 100 ? 0 : 1), "Mbps");
    setVal("#ovUl", ul === null ? "—" : ul.toFixed(ul >= 100 ? 0 : 1), "Mbps");

    // 流量：overview.system.traffic 是权威来源
    var tr = (ov && ov.system && ov.system.traffic) || {};
    var q = (cellData && cellData.quota && cellData.quota.usage) || (radio.quota && radio.quota.usage) || {};
    function pick(a, b) { return (a !== undefined ? a : b); }
    setText("#ovRx", fmtBytes(num(pick(tr.todayDownBytes, q.todayDownBytes))));
    setText("#ovTx", fmtBytes(num(pick(tr.todayUpBytes, q.todayUpBytes))));
    setText("#ovMRx", fmtBytes(num(pick(tr.monthDownBytes, q.monthDownBytes))));
    setText("#ovMTx", fmtBytes(num(pick(tr.monthUpBytes, q.monthUpBytes))));

    // 网络信息
    setText("#ovRat", mnet ? ratLabel(mnet.rat) : "—");
    setText("#ovAgg", agg && agg.supported ? (agg.enabled ? "已启用" : "未启用") : "—");
    setText("#ovWan", wanIpFromDump(netdump, ov));
    setText("#ovApn", (mnet && (mnet.currentApn || mnet.apn)) || "—");
    var lanDevs = (ov && ov.lan && ov.lan.devices) || [];
    setText("#ovClients", lanDevs.length ? lanDevs.length + " 台" : "—");
    setText("#ovUptime", fmtUptime(num((ov && ov.system && ov.system.uptime) || radio.uptime)));

    var temp = num(radio.temperature);
    setText("#dvTemp", temp === null ? "—" : temp.toFixed(1) + " °C");
    var sys = (radio.system) || {};
    var sysOv = (ov && ov.system) || {};
    var memOv = sysOv.memory || {};
    var devTemp = num(sysOv.temperature);
    setText("#dvTemp2", devTemp === null ? "—" : devTemp.toFixed(1) + " °C");
    var cpu = num(sysOv.cpu);
    if (cpu === null) cpu = num(sys.cpuPct) !== null ? num(sys.cpuPct) : num(radio.cpuPct);
    var ram = num(memOv.usedPercent);
    if (ram === null) ram = num(sys.ramPct) !== null ? num(sys.ramPct) : num(radio.ramPct);
    setText("#dvCpu", cpu === null ? "—" : cpu.toFixed(0) + " %");
    setText("#dvRam", ram === null ? "—" : ram.toFixed(0) + " %");
    var memUsed = num(memOv.usedBytes), memTotal = num(memOv.totalBytes);
    setText("#dvMem", (memUsed === null || memTotal === null) ? "—"
      : fmtBytes(memUsed) + " / " + fmtBytes(memTotal));

    // 设备页：速率卡
    setVal("#dvLiveDl", dl === null ? "—" : dl.toFixed(dl >= 100 ? 0 : 1), "Mbps");
    setVal("#dvLiveUl", ul === null ? "—" : ul.toFixed(ul >= 100 ? 0 : 1), "Mbps");
    setText("#dvToday", fmtBytes(num(tr.todayBytes)));
    setText("#dvMonth", fmtBytes(num(tr.monthBytes)));
    renderDeviceInfo(ov, radio);

    // 信号页
    setVal("#sgRsrp", rsrp === null ? "—" : rsrp, "dBm");
    setVal("#sgRsrq", num(s.rsrq) === null ? "—" : num(s.rsrq), "dB");
    setVal("#sgSinr", sinr === null ? "—" : sinr, "dB");
    setVal("#sgRssi", num(s.rssi) === null ? "—" : num(s.rssi), "dBm");
    bar("#bRsrp", pct(rsrp === null ? -140 : rsrp, -140, -80));
    bar("#bRsrq", pct(num(s.rsrq) === null ? -20 : num(s.rsrq), -20, -3));
    bar("#bSinr", pct(sinr === null ? -10 : sinr, -10, 30));
    bar("#bRssi", pct(num(s.rssi) === null ? -110 : num(s.rssi), -110, -50));
    setText("#sgBand", band || "—");
    setText("#sgArfcn", s.channel || "—");
    setText("#sgPci", s.pci === undefined ? "—" : s.pci);
    setText("#sgCell", s.cellId || "—");
    setText("#sgTac", s.tac === undefined ? "—" : s.tac);

    renderCarriers(cars);
    renderNeighbors(radio.neighbors || []);
    renderClients(lanDevs);
    renderWifiClients(lanDevs);
    renderControls(mnet, cellData);
    setText("#stHost", bareHost(hostOfState()));
    setText("#stRemote", hostLabel(state.host));
    renderFlow(tr);
    setText("#stQuota", fmtBytes(num(pick(tr.monthBytes, q.monthBytes))) + " / 月");
    if (ov && ov.board && ov.board.release) {
      setText("#stVersion", "CPE数据看板 1.0 · " + ov.board.release.description);
      setText("#stOta", ov.board.release.version || "—");
    }
  }

  function num(v) {
    if (v === null || v === undefined || v === "") return null;
    var n = Number(v); return isNaN(n) ? null : n;
  }
  function bar(sel, p) { var e = $(sel); if (e) e.style.width = clamp(p, 2, 100) + "%"; }
  function wanIp(ov) {
    var w = (ov && ov.wan) || {};
    if (w.ipv4) return w.ipv4;
    if (w.addresses && w.addresses.length) return w.addresses[0].address || "";
    if (ov && ov.modem && ov.modem.wanIpv4) return ov.modem.wanIpv4;
    return "—";
  }
  function wanIpFromDump(dump, ov) {
    var list = (dump && dump.interface) || [];
    for (var i = 0; i < list.length; i++) {
      var it = list[i] || {};
      var name = String(it.interface || it["interface"] || "");
      if (!/modem|wwan|5g|usb/i.test(name)) continue;
      if (!it.up) continue;
      var a = (it["ipv4-address"] || [])[0];
      if (a && a.address) return a.address + (a.mask !== undefined ? "/" + a.mask : "");
    }
    for (var j = 0; j < list.length; j++) {
      var x = list[j] || {};
      if (x.up && x["ipv4-address"] && x["ipv4-address"][0] && x.interface !== "lan") {
        return x["ipv4-address"][0].address;
      }
    }
    return wanIp(ov);
  }
  function ratLabel(code) {
    var map = { "15": "5G SA", "14": "5G NSA", "13": "5G", "12": "5G", "11": "4G", "10": "4G", "9": "4G" };
    return map[String(code)] || (code ? ("制式 " + code) : "—");
  }

  function renderCarriers(cars) {
    var box = $("#caList"); if (!box) return;
    if (!cars || !cars.length) { box.innerHTML = '<div class="li"><div class="grow muted">暂无载波信息</div></div>'; return; }
    var html = "";
    for (var i = 0; i < cars.length; i++) {
      var c = cars[i], isPcc = String(c.role || "").toLowerCase() === "pcc" || i === 0;
      html += '<div class="ca">' +
        '<span class="tag' + (isPcc ? '' : ' scc') + '">' + (isPcc ? "PCC" : "SCC") + '</span>' +
        '<div class="grow"><div style="font-size:14px;font-weight:600">' + (c.band || "—") +
        (c.dlBandwidthMHz ? ' · ' + c.dlBandwidthMHz + "MHz" : '') + '</div>' +
        '<div class="muted" style="font-size:11.5px;margin-top:2px">ARFCN ' + (c.channel || "—") +
        ' · PCI ' + (c.pci === undefined ? "—" : c.pci) + '</div></div>' +
        '</div>';
    }
    box.innerHTML = html;
  }

  function renderNeighbors(list) {
    var box = $("#nbList"); if (!box) return;
    if (!list || !list.length) {
      box.innerHTML = '<div class="li" style="justify-content:center"><span class="muted">暂无邻区数据</span></div>';
      setText("#nbMeta", "—"); return;
    }
    var arr = list.filter(function (x) { return x && x.role !== "serving"; });
    arr.sort(function (a, b) { return (num(b.rsrp) || -999) - (num(a.rsrp) || -999); });
    var html = "";
    for (var i = 0; i < arr.length; i++) {
      var x = arr[i], rsrp = num(x.rsrp);
      html += '<div class="nb">' +
        '<div class="b">' + (x.band || "—") + '</div>' +
        '<div class="p">' + (x.pci === undefined ? "—" : x.pci) + '</div>' +
        '<div class="s"><i style="width:' + (rsrp === null ? 4 : clamp(pct(rsrp, -140, -80), 3, 100)) + '%"></i></div>' +
        '<div class="d">' + (rsrp === null ? "—" : rsrp + " dBm") + '</div>' +
        '</div>';
    }
    box.innerHTML = html;
    setText("#nbMeta", arr.length + " 个邻区 · 按 RSRP 排序");
  }

  /* ---------------- 禁网（暂停上网） ---------------- */
  var PAUSE = { map: {}, rev: null, canPause: true };
  var LAST_DEVS = [];
  function applyPauseData(d) {
    var p = (d && d.data) || d || {};
    PAUSE.rev = p.revision || null;
    PAUSE.canPause = p.can_pause !== false;
    PAUSE.map = {};
    var arr = p.paused || [];
    for (var i = 0; i < arr.length; i++) {
      var r = arr[i];
      if (r && r.mac) PAUSE.map[String(r.mac).toUpperCase()] = r;
    }
  }
  function loadPause() {
    return call("client_access").then(function (d) {
      applyPauseData(d);
      if (LAST_DEVS.length) renderClients(LAST_DEVS);
      return PAUSE;
    }).catch(function () { return PAUSE; });
  }
  function togglePause(mac, name, btn) {
    if (!mac) return;
    var paused = !!PAUSE.map[String(mac).toUpperCase()];
    if (btn.disabled) return;
    btn.disabled = true;
    function submit() {
      var payload = { mac: mac, paused: !paused };
      if (!paused && name && name !== mac) payload.name = String(name).slice(0, 64);
      var tid = hex32();
      btn.textContent = "处理中…";
      call("config_submit", { id: tid, kind: "client_access", payload: JSON.stringify(payload), revision: PAUSE.rev })
        .then(function (st) { return waitConfig(tid, st, null); })
        .then(function () {
          toast(paused ? "已恢复该设备上网" : "已禁止该设备上网");
          return loadPause();
        })
        .catch(function (e) {
          var msg = e.message || "操作失败";
          if (/busy|待确认|未明/.test(msg)) {
            toast("上一次操作还在确认，稍后自动重试");
            setTimeout(function () {
              loadPause().then(function () { btn.disabled = false; togglePause(mac, name, btn); });
            }, 4500);
            return;
          }
          toast(msg);
        })
        .then(function () { btn.disabled = false; btn.textContent = paused ? "禁网" : "已禁网"; });
    }
    if (!PAUSE.rev) {
      loadPause().then(function () {
        if (!PAUSE.rev) { btn.disabled = false; toast("暂时读不到访问策略，请稍后重试"); return; }
        submit();
      });
      return;
    }
    submit();
  }

  function renderClients(devs) {
    LAST_DEVS = devs || [];
    var box = $("#clientList"); if (!box) return;
    if (!devs || !devs.length) {
      box.innerHTML = '<div class="li" style="justify-content:center"><span class="muted">当前没有在线设备</span></div>';
      setText("#cliMeta", "—"); return;
    }
    var html = "";
    for (var i = 0; i < devs.length; i++) {
      var d = devs[i];
      var name = d.name || d.hostname || "未知设备";
      var ip = d.ip || (d.ips && d.ips[0]) || "—";
      var band = d.band === "5g" ? "5G" : (d.band === "2g" ? "2.4G" : "");
      var macU = String(d.mac || "").toUpperCase();
      var paused = !!PAUSE.map[macU];
      html += '<div class="li"><div class="grow">' +
        '<div style="font-size:14.5px">' + esc(name) + (paused ? ' <span class="badge" style="font-size:10.5px">已禁网</span>' : '') + '</div>' +
        '<div class="muted" style="font-size:11.5px;margin-top:2px">' + ip + ' · ' + (d.mac || "") + (band ? " · " + band : "") + '</div>' +
        '</div>' +
        (d.mac ? '<button class="pbtn' + (paused ? ' on' : '') + '" data-pause="' + esc(d.mac) + '" data-name="' + esc(name) + '"' + (PAUSE.canPause === false && !paused ? ' disabled' : '') + '>' + (paused ? "恢复" : "禁网") + '</button>' : '') +
        (d.online === false ? '<span class="badge" style="font-size:11px">离线</span>' : '') +
        '</div>';
    }
    box.innerHTML = html;
    setText("#cliMeta", devs.length + " 台设备在线");
  }

  function esc(s) { return String(s).replace(/[<>&"]/g, function (c) { return { "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]; }); }

  /* ---------------- Wi-Fi 页 / 设备页 ---------------- */
  var LAST_WIFI = [];
  function ifaceName(dump) {
    var list = (dump && dump.interface) || [];
    for (var i = 0; i < list.length; i++) {
      var it = list[i] || {};
      var n = String(it.interface || it["interface"] || "");
      if (/modem|wwan|5g|usb/i.test(n) && it.up) return n;
    }
    for (var j = 0; j < list.length; j++) {
      var n2 = String((list[j] || {}).interface || (list[j] || {})["interface"] || "");
      if (/modem|wwan|5g|usb/i.test(n2)) return n2;
    }
    return "—";
  }
  function renderSpeedWifi() {
    var onN = LAST_WIFI.filter(function (r) { return r.enabled === true && r.region_blocked !== true; }).length;
    setText("#wfOn", LAST_WIFI.length ? (onN + " / " + LAST_WIFI.length + " 个") : "—");
    var box = $("#spWifi"); if (!box) return;
    if (!LAST_WIFI.length) {
      box.innerHTML = '<div class="li" style="justify-content:center"><span class="muted">暂无无线信息</span></div>';
      return;
    }
    box.innerHTML = LAST_WIFI.map(function (r) {
      var on = r.enabled === true && r.region_blocked !== true;
      var st = r.region_blocked ? "本地区停用" : (r.active ? "广播中" : (on ? "已开启" : "已关闭"));
      return '<div class="chan"><div><b>' + esc(bandLabel(r.band)) + '</b> ' +
        '<span style="display:block;margin-top:2px">' + esc(r.ssid || "—") + ' · ' + esc(SEC_LABELS[r.security] || r.security || "开放") +
        (r.channel ? ' · 信道 ' + esc(String(r.channel)) : '') + '</span></div>' +
        '<span>' + esc(st) + '</span></div>';
    }).join("");
  }
  function renderWifiClients(devs) {
    var box = $("#wifiClients"); if (!box) return;
    var wifi = (devs || []).filter(function (d) { return d.band || d.connectionKind === "wifi"; });
    setText("#wfClients", wifi.length ? wifi.length + " 台" : "0 台");
    if (!wifi.length) {
      box.innerHTML = '<div class="li" style="justify-content:center"><span class="muted">当前没有无线设备连接</span></div>';
      return;
    }
    box.innerHTML = wifi.map(function (d) {
      var link = (d.wifiLinks && d.wifiLinks[0]) || {};
      var sig = num(link.signalDbm);
      var bandTxt = d.band === "5g" ? "5 GHz" : (d.band === "2g" ? "2.4 GHz" : "无线");
      var sub = [d.ip || "—", bandTxt];
      if (sig !== null) sub.push(sig + " dBm");
      if (num(link.downMbps) !== null) sub.push(num(link.downMbps).toFixed(0) + " Mbps");
      return '<div class="li"><div class="grow"><div style="font-size:14.5px">' + esc(d.name || d.hostname || "未知设备") + '</div>' +
        '<div class="muted" style="font-size:11.5px;margin-top:2px">' + esc(sub.join(" · ")) + '</div></div>' +
        '<span class="badge' + (sig !== null && sig > -55 ? ' g' : '') + '">' + esc(bandTxt) + '</span></div>';
    }).join("");
  }
  function renderDeviceInfo(ov, rad) {
    var b = (ov && ov.board) || {};
    var rel = b.release || {};
    setText("#dvModel", b.model || "SoftBank Air6");
    (function () {
      // 固件里 release.description 有时把版本号写了两遍（如 "Sios 1.1.5 1.1.5"），这里去掉相邻重复
      var raw = String(rel.description || rel.version || "—").replace(/\s+/g, " ").trim();
      var parts = raw.split(" "), out = [];
      for (var i = 0; i < parts.length; i++) { if (i === 0 || parts[i] !== parts[i - 1]) out.push(parts[i]); }
      setText("#dvVersion", out.join(" "));
    })();
    setText("#dvUptime", fmtUptime(num(((ov && ov.system) || {}).uptime || (ov && ov.uptime))));
    var sub = (rad && rad.subscription) || {};
    setText("#dvSim", rad && rad.simReady === true ? "已就绪" : (rad && rad.simReady === false ? "未检测到" : "—"));
    setText("#dvCarrier", (rad && rad.operator) || "—");
    setText("#dvRat", (rad && rad.networkGeneration) || "—");
    setText("#dvApn", sub.apn || "—");
    setText("#dvSubDl", num(sub.dlKbps) === null ? "—" : (num(sub.dlKbps) / 1000).toFixed(0) + " Mbps");
    setText("#dvSubUl", num(sub.ulKbps) === null ? "—" : (num(sub.ulKbps) / 1000).toFixed(0) + " Mbps");
  }
  function loadIdentity() {
    call("device_identity").then(function (id) {
      id = id || {};
      setText("#dvImei", id.imei || "—");
      setText("#dvSerial", id.serial || "—");
    }).catch(function () { });
  }
  var _spDiagWired = false;

  /* ---------------- 控制页状态 ---------------- */
  var RAT_OPTS = null;
  function renderControls(mnet, cellData) {
    if (mnet) {
      setText("#ctlApn", mnet.currentApn || mnet.apn || "—");
      var sw = $("#swFlight");
      if (sw) sw.classList.toggle("on", mnet.flight === true);
      var sel = $("#selRat");
      if (sel && mnet.options && mnet.options.length && !RAT_OPTS) {
        RAT_OPTS = mnet.options;
        var html = "";
        for (var i = 0; i < mnet.options.length; i++) {
          var o = mnet.options[i];
          var val = Array.isArray(o) ? o[0] : (o.value !== undefined ? o.value : o);
          var lab = Array.isArray(o) ? o[1] : (o.label || o.name || val);
          html += '<option value="' + esc(val) + '">' + esc(lab) + '</option>';
        }
        sel.innerHTML = html;
        sel.value = String(mnet.rat || "");
      }
    }
    var caps = (cellData && cellData.capabilities) || {};
    var radio = (cellData && cellData.radio) || {};
    if (!state.bands.length) buildBands(radio);
  }

  var COMMON_BANDS = [1, 3, 5, 8, 28, 41, 77, 78, 79];
  function buildBands(radio) {
    var grid = $("#bandGrid"); if (!grid) return;
    var support = [];
    var src = radio && radio.bandSupport;
    if (Array.isArray(src)) support = src.slice();
    if (!support.length) support = COMMON_BANDS;
    support.sort(function (a, b) { return a - b; });
    var html = "";
    for (var i = 0; i < support.length; i++) {
      html += '<div class="band" data-band="' + support[i] + '">n' + support[i] + '</div>';
    }
    grid.innerHTML = html;
    grid.addEventListener("click", function (e) {
      var b = e.target.closest(".band"); if (!b) return;
      b.classList.toggle("on");
    });
  }

  /* ---------------- 锁频 / 锁小区 ---------------- */
  function readLock() {
    $("#lkLte").textContent = "读取中…";
    $("#lkNr").textContent = "读取中…";
    return panelRead("lock_status", { modem: "air6", force: false })
      .then(function (r) { return panelJob(r, 90000); })
      .then(function (st) {
        state.lock = st;
        var groups = st.bandGroups || st.groups || {};
        var lte = groups.LTE, nr = groups.NR || groups.NR_NSA;
        setText("#lkLte", lockLabel(lte));
        setText("#lkNr", lockLabel(nr));
        return st;
      })
      .catch(function (e) {
        setText("#lkLte", "读取失败");
        setText("#lkNr", "读取失败");
        toast(e.message || "锁定状态读取失败");
      });
  }
  function lockLabel(g) {
    if (!g) return "未开放";
    var mode = g.mode;
    if (mode === 0 || mode === undefined) return "自动选择";
    var bands = g.entries || g.bands || [];
    if (bands.length) {
      return "锁定 " + bands.map(function (e) { return "n" + (e.band || e); }).join(" / ");
    }
    return "已锁定（模式 " + mode + "）";
  }

  function freshLockState() {
    return panelRead("lock_status", { modem: "air6", force: true }).then(function (r) { return panelJob(r, 60000); });
  }

  function applyBandLock(auto) {
    var chosen = $$("#bandGrid .band.on").map(function (e) { return Number(e.dataset.band); });
    if (!auto && !chosen.length) { toast("请先选择要锁定的频段"); return; }
    var op = auto
      ? { rat: "NR", mode: "auto", entries: [], target: "band" }
      : { rat: "NR", mode: "band", entries: chosen.map(function (b) { return { band: b }; }), target: "band" };
    toast("正在核对当前锁定状态…");
    freshLockState()
      .then(function () { return runPanel("lock_prepare", { modem: "air6", operation: op }, 90000); })
      .then(function (prep) {
        toast("正在下发锁定配置…");
        return runPanel("lock_execute", {
          modem: "air6", operation: op,
          revision: prep.revision, confirmation: prep.confirmation
        }, 330000);
      })
      .then(function (r) {
        if (!r || r.savedVerified !== true) throw new Error((r && r.note) || "模组未确认本次锁定");
        toast(auto ? "已恢复自动选网" : "频段锁定成功");
        setTimeout(function () { readLock(); refresh(); }, 1200);
      })
      .catch(function (e) {
        toast(e.message || "锁定失败");
        if (/变化|刷新|conflict/.test(e.message || "")) setTimeout(readLock, 800);
      });
  }

  function applyCellLock() {
    var pci = Number($("#cellPci").value), arfcn = Number($("#cellArfcn").value);
    if (!pci || !arfcn) { toast("请填写 PCI 与 ARFCN"); return; }
    var op = { rat: "NR", mode: 1, entries: [{ pci: pci, arfcn: arfcn }], target: "cell" };
    toast("正在核对当前锁定状态…");
    freshLockState()
      .then(function () { return runPanel("lock_prepare", { modem: "air6", operation: op }, 90000); })
      .then(function (prep) {
        toast("正在下发小区锁定…");
        return runPanel("lock_execute", {
          modem: "air6", operation: op,
          revision: prep.revision, confirmation: prep.confirmation
        }, 330000);
      })
      .then(function (r) {
        if (!r || r.savedVerified !== true) throw new Error((r && r.note) || "模组未确认本次锁定");
        toast("小区锁定成功");
        setTimeout(function () { readLock(); refresh(); }, 1200);
      })
      .catch(function (e) {
        toast(e.message || "锁定失败，参数可能不被模组接受");
        if (/变化|刷新|conflict/.test(e.message || "")) setTimeout(readLock, 800);
      });
  }

  function unlockAll() {
    toast("正在解锁…");
    panelRead("lock_status", { modem: "air6", force: true })
      .then(function (r) { return panelJob(r, 90000); })
      .then(function (st) {
        var groups = st.bandGroups || st.groups || {}, ops = [];
        ["LTE", "NR", "NR_NSA"].forEach(function (rat) {
          var g = groups[rat];
          if (!g) return;
          if (g.mode !== 0 && g.mode !== undefined) ops.push({ rat: rat, mode: "auto", entries: [] });
        });
        if (!ops.length) throw new Error("当前已是自动选择");
        return ops.reduce(function (p, op) {
          return p.then(function () {
            return runPanel("lock_prepare", { modem: "air6", operation: op }, 90000)
              .then(function (prep) {
                return runPanel("lock_execute", {
                  modem: "air6", operation: op,
                  revision: prep.revision, confirmation: prep.confirmation
                }, 330000);
              })
              .then(function (r) {
                if (!r || r.savedVerified !== true) throw new Error((r && r.note) || "模组未确认本次解锁");
              });
          });
        }, Promise.resolve());
      })
      .then(function () { toast("已清除锁定"); setTimeout(function () { readLock(); refresh(); }, 1200); })
      .catch(function (e) { toast(e.message || "解锁失败"); });
  }

  /* ---------------- 远程访问 ---------------- */
  var REMOTE_KEY = "cpe.hosts";
  var LOCAL_ADDR = "192.168.17.1";

  /* ---------------- 自动识别设备地址 ----------------
     网页层读不到 Wi-Fi 网关，所以：安卓由原生给出当前默认网关，
     iOS 没有对应接口，就按常见网关地址并发探测，谁答应 ubus 就是谁。 */
  var GATEWAY_CANDIDATES = [
    "192.168.17.1", "192.168.1.1", "192.168.0.1",
    "192.168.31.1", "192.168.8.1", "192.168.100.1"
  ];
  var PROBE_BODY = JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "call",
    params: ["00000000000000000000000000000000", "session", "access", {}]
  });

  function probeAlive(addr) {
    return rawFetch(addr, "/ubus", "POST", PROBE_BODY).then(function (text) {
      return !!text && text.indexOf("jsonrpc") >= 0;
    }).catch(function () { return false; });
  }

  function candidateList() {
    var list = [];
    try {
      if (window.AndroidBridge && window.AndroidBridge.getGateway) {
        var g = normHost(window.AndroidBridge.getGateway());
        if (g) list.push(g);
      }
    } catch (e) { }
    for (var i = 0; i < GATEWAY_CANDIDATES.length; i++) {
      if (list.indexOf(GATEWAY_CANDIDATES[i]) < 0) list.push(GATEWAY_CANDIDATES[i]);
    }
    return list;
  }

  function autodetectHost() {
    var list = candidateList();
    return new Promise(function (resolve) {
      var settled = false, left = list.length;
      function finish(v) { if (!settled) { settled = true; resolve(v); } }
      list.forEach(function (addr) {
        probeAlive(addr).then(function (ok) {
          if (ok) finish(addr);
          else if (--left === 0) finish("");
        });
      });
      setTimeout(function () { finish(""); }, 5000);
    });
  }


  // 统一规范化地址：全角括号转半角、去路径、IPv6 裸地址自动补方括号；保留 http/https 前缀
  function normHost(h) {
    h = String(h || "").trim()
      .replace(/[【「（〈]/g, "[").replace(/[】」）〉]/g, "]");
    var scheme = "";
    if (/^https:\/\//i.test(h)) { scheme = "https://"; h = h.slice(8); }
    else if (/^http:\/\//i.test(h)) { scheme = "http://"; h = h.slice(7); }
    h = h.replace(/\/.*$/, "");
    if (h.indexOf(":") >= 0 && h.indexOf("[") < 0) h = "[" + h + "]";
    return scheme + h;
  }
  function bareHost(h) { return String(h || "").replace(/^https?:\/\//i, ""); }
  function isPrivateHost(h) {
    h = bareHost(h).replace(/^\[/, "").replace(/\]$/, "");
    if (h === "::1" || /^fe80:/i.test(h) || /^f[cd][0-9a-f]{2}:/i.test(h)) return true;
    if (h.indexOf(":") >= 0) return false;
    return /^192\.168\.|^10\.|^127\.|^172\.(1[6-9]|2\d|3[01])\.|^169\.254\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h);
  }
  function loadProfiles() {
    var list = [];
    try {
      var raw = localStorage.getItem(REMOTE_KEY);
      if (raw) list = JSON.parse(raw) || [];
    } catch (e) { list = []; }
    if (!list.some(function (p) { return p.addr === LOCAL_ADDR; })) {
      list.unshift({ label: "家庭局域网", addr: LOCAL_ADDR });
    }
    return list;
  }
  // 每台设备各自把自己当前拿到的公网 IPv6 收进入口列表，避免写死某一台机器的地址
  function autoAddWanV6() {
    var v6 = "";
    try { v6 = wanV6FromDump(state.netdump); } catch (e) { v6 = ""; }
    if (!v6) return;
    var addr = "[" + v6 + "]";
    var list = loadProfiles();
    if (list.some(function (p) { return p.addr === addr; })) return;
    list.push({ label: "公网 IPv6（蜂窝）", addr: addr });
    saveProfiles(list);
  }
  function saveProfiles(list) {
    try { localStorage.setItem(REMOTE_KEY, JSON.stringify(list)); } catch (e) { }
  }
  function hostOfState() { return state.host || LOCAL_ADDR; }
  function hostLabel(h) {
    h = String(h || "");
    if (h === LOCAL_ADDR) return "本地";
    if (/^softbank|^cpe/i.test(h)) return "远程";
    return isPrivateHost(h) ? "内网" : "远程";
  }
  function probeHost(addr) {
    var a = normHost(addr);
    if (!a) return Promise.reject(new Error("请填写地址"));
    var base = /^https?:\/\//i.test(a) ? "" : "http://";
    return fetch(base + a + "/ubus", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "call",
        params: [GUEST, "session", "login", { username: "root", password: state.pass, timeout: 900 }]
      })
    }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }).then(function (j) {
      var s = j && j.result && j.result[1] && j.result[1].ubus_rpc_session;
      if (!s) throw new Error("登录未通过");
      return j.result[1];
    });
  }
  function applyHost(addr) {
    var a = normHost(addr);
    if (!a) throw new Error("请填写地址");
    state.host = a; state.sid = "";
    return rpc("session", "login", { username: "root", password: state.pass, timeout: 900 }, GUEST)
      .then(function (v) {
        if (!v || !v.ubus_rpc_session) throw new Error("该地址未接受登录");
        state.sid = v.ubus_rpc_session;
        try { localStorage.setItem("cpe.host", a); } catch (e) { }
        setText("#stHost", bareHost(a));
        setText("#stRemote", hostLabel(a));
        refresh(); loadWifi(); loadIdentity();
      });
  }
  function wanV6FromDump(dump) {
    var list = (dump && dump.interface) || [];
    var order = ["wan6", "modem5g_6", "wan_6", "modem6"];
    for (var k = 0; k < order.length; k++) {
      for (var i = 0; i < list.length; i++) {
        var it = list[i] || {};
        if (String(it.interface || "") !== order[k] || !it.up) continue;
        var arr = it["ipv6-address"] || [];
        for (var j = 0; j < arr.length; j++) {
          var ip = String((arr[j] || {}).address || "");
          if (ip && !isPrivateHost(ip) && ip.indexOf("::") !== 0 && !/^fe80/i.test(ip)) return ip;
        }
      }
    }
    for (var m = 0; m < list.length; m++) {
      var y = list[m] || {};
      if (!y.up || y.interface === "lan" || /lan/i.test(String(y.interface || ""))) continue;
      var a2 = y["ipv6-address"] || [];
      for (var n = 0; n < a2.length; n++) {
        var ip2 = String((a2[n] || {}).address || "");
        if (/^(240[0-9a-f]|24[1-9]|2[0-9a-f]{2}):/i.test(ip2) && !isPrivateHost(ip2)) return ip2;
      }
    }
    return "";
  }
  function openRemoteSheet() {
    var list = loadProfiles();
    var wanIp = "";
    try {
      var ov = state.data || {};
      var w = ov.wan || {};
      wanIp = w.ipv4 || (w.addresses && w.addresses[0] && w.addresses[0].address) || "";
    } catch (e) { }
    if (!wanIp) {
      var dump = (state.netdump && state.netdump.interface) || [];
      for (var i = 0; i < dump.length; i++) {
        var n = String(dump[i].interface || "");
        if (/modem|wwan|5g/i.test(n)) {
          var a0 = (dump[i]["ipv4-address"] || [])[0];
          if (a0 && a0.address) { wanIp = a0.address; break; }
        }
      }
    }
    var wanV6 = wanV6FromDump(state.netdump);
    var wanState = wanV6 ? "公网 IPv6 直连可用"
      : (!wanIp ? "—"
        : (isPrivateHost(wanIp) ? "运营商内网" : "公网地址"));
    var rows = "";
    if (wanV6) {
      var v6addr = "[" + wanV6 + "]";
      var v6known = list.some(function (p) { return p.addr === v6addr; });
      if (!v6known) {
        rows += '<div class="li sel" data-addr="' + esc(v6addr) + '">' +
          '<div class="grow"><div style="font-size:14.5px">公网 IPv6 直连（蜂窝可用）</div>' +
          '<div class="muted" style="font-size:11.5px;margin-top:2px">' + esc(v6addr) + '</div></div>' +
          '<span class="badge g">当前</span></div>';
      }
    }
    rows += list.map(function (p) {
      var cur = p.addr === hostOfState();
      return '<div class="li sel" data-addr="' + esc(p.addr) + '">' +
        '<div class="grow"><div style="font-size:14.5px">' + esc(p.label || p.addr) + '</div>' +
        '<div class="muted" style="font-size:11.5px;margin-top:2px">' + esc(p.addr) + '</div></div>' +
        (cur || p.addr === LOCAL_ADDR ? '' : '<button class="btn gray" data-del="' + esc(p.addr) + '" style="padding:5px 10px;font-size:12px;margin-right:6px">删除</button>') +
        '<span class="badge' + (cur ? ' g' : '') + '">' + (cur ? "当前" : "切换") + '</span></div>';
    }).join("");
    var s = openSheet('<h3>远程访问</h3>' +
      '<div class="card tight">' +
      '<div class="li"><div class="grow">当前入口</div><div class="r num">' + esc(bareHost(hostOfState())) + '</div></div>' +
      (wanV6 ? '<div class="li"><div class="grow">公网 IPv6</div><div class="r num" style="font-size:11px">' + esc(wanV6) + '</div></div>' : '') +
      '<div class="li"><div class="grow">WAN IPv4</div><div class="r num">' + esc(wanIp || "—") + '</div></div>' +
      '<div class="li"><div class="grow">外网可达性</div><div class="r">' + esc(wanState) + '</div></div>' +
      '</div>' +
      '<div class="k" style="margin:14px 4px 8px">入口列表</div>' +
      '<div class="card tight" id="rmList">' + rows + '</div>' +
      '<div class="k" style="margin:14px 4px 8px">新增远程入口</div>' +
      '<input id="rmHost" type="text" inputmode="url" placeholder="https://xxx.cpolar.cn 或 [IPv6] 或 ddns 域名" autocomplete="off" spellcheck="false">' +
      '<div class="btns"><button class="btn ghost" id="rmTest">测试连通</button><button class="btn" id="rmAdd">保存并切换</button></div>' +
      '<div class="muted" id="rmStat" style="margin-top:10px;min-height:18px">' +
      '外网走「公网 IPv6 直连」或 cpolar 隧道。</div>' +
      '<div class="btns"><button class="btn gray" id="rmClose">关闭</button></div>');
    s.querySelector("#rmClose").onclick = closeSheet;
    var stat = s.querySelector("#rmStat");
    s.querySelector("#rmList").addEventListener("click", function (e) {
      var del = e.target.closest ? e.target.closest("[data-del]") : null;
      if (del) {
        var da = del.getAttribute("data-del");
        saveProfiles(loadProfiles().filter(function (p) { return p.addr !== da; }));
        toast("已删除入口");
        closeSheet();
        setTimeout(openRemoteSheet, 120);
        return;
      }
      var b = e.target.closest ? e.target.closest("[data-addr]") : null;
      if (!b) return;
      var addr = b.getAttribute("data-addr");
      stat.textContent = "正在切换到 " + addr + "…";
      applyHost(addr).then(function () {
        closeSheet(); toast("已切换到 " + addr);
      }).catch(function (err) { stat.textContent = "切换失败：" + (err.message || "不可达"); });
    });
    s.querySelector("#rmTest").onclick = function () {
      var a = s.querySelector("#rmHost").value.trim();
      if (!a) { stat.textContent = "请先填写入口地址"; return; }
      stat.textContent = "正在测试 " + a + " …";
      probeHost(a).then(function (d) {
        stat.textContent = "连通成功：管理会话已建立";
        stat.style.color = "#00d68f";
      }).catch(function (err) {
        stat.textContent = "不可达：" + (err.message || "连接失败");
        stat.style.color = "#ff7b7d";
      });
    };
    s.querySelector("#rmAdd").onclick = function () {
      var a = s.querySelector("#rmHost").value.trim();
      if (!a) { stat.textContent = "请先填写入口地址"; return; }
      var norm = normHost(a);
      var list2 = loadProfiles();
      if (!list2.some(function (p) { return p.addr === norm; })) {
        list2.push({ label: isPrivateHost(norm) ? "远程内网" : "远程", addr: norm });
        saveProfiles(list2);
      }
      stat.textContent = "正在切换…";
      applyHost(norm).then(function () { closeSheet(); toast("已切换到 " + norm); })
        .catch(function (err) { stat.textContent = "已保存，但当前切换失败：" + (err.message || "不可达"); });
    };
  }

  /* ---------------- 流量预警 ---------------- */
  var QUOTA_KEY = "cpe.quota";
  var _overNotified = false;
  function loadQuotaCfg() {
    var cfg = { gb: 0, warn: 80 };
    try {
      var raw = localStorage.getItem(QUOTA_KEY);
      if (raw) {
        var o = JSON.parse(raw) || {};
        cfg.gb = Number(o.gb) || 0;
        cfg.warn = Number(o.warn) || 80;
      }
    } catch (e) { }
    return cfg;
  }
  function saveQuotaCfg(cfg) {
    try { localStorage.setItem(QUOTA_KEY, JSON.stringify(cfg)); } catch (e) { }
  }
  function renderFlow(tr) {
    var cfg = loadQuotaCfg();
    var used = num(tr && tr.monthBytes);
    var fill = $("#flowFill"), tip = $("#flowTip");
    setText("#stQuotaWarn", cfg.gb > 0 ? (cfg.gb + " GB · " + cfg.warn + "%") : "未设置");
    if (!fill) return;
    if (!(cfg.gb > 0)) {
      setText("#flowTxt", "本月已用 " + fmtBytes(used));
      setText("#flowPct", "上限未设置");
      fill.style.width = "0%";
      fill.className = "";
      if (tip) { tip.textContent = ""; tip.className = "flowtip"; }
      return;
    }
    var limit = cfg.gb * 1073741824;
    var pctv = used === null ? 0 : used / limit * 100;
    var shown = Math.min(100, pctv);
    fill.style.width = (pctv <= 0.6 && used > 0 ? 0.6 : shown) + "%";
    fill.className = pctv >= 100 ? "over" : (pctv >= cfg.warn ? "warn" : "");
    setText("#flowTxt", "本月已用 " + fmtBytes(used) + " / " + cfg.gb + " GB");
    setText("#flowPct", pctv.toFixed(pctv < 10 ? 1 : 0) + " %");
    if (tip) {
      if (pctv >= 100) {
        tip.className = "flowtip over";
        tip.textContent = "已超出本月额度 " + fmtBytes(used - limit) + "，建议限制大流量应用或等待套餐重置。";
        if (!_overNotified) {
          _overNotified = true;
          toast("本月流量已超出设定的 " + cfg.gb + " GB 额度");
        }
      } else if (pctv >= cfg.warn) {
        tip.className = "flowtip warn";
        tip.textContent = "已用到额度的 " + pctv.toFixed(0) + "%，剩余约 " + fmtBytes(Math.max(0, limit - (used || 0))) + "。";
      } else {
        tip.className = "flowtip";
        tip.textContent = "剩余约 " + fmtBytes(Math.max(0, limit - (used || 0))) + " 可用。";
      }
    }
  }
  function openQuotaWarnSheet() {
    var cfg = loadQuotaCfg();
    var s = openSheet('<h3>流量预警</h3>' +
      '<div class="muted" style="margin-bottom:12px">按月累计流量计算，超过阈值时进度条转黄、超额转红并弹一次提醒。</div>' +
      '<input id="qGb" type="number" inputmode="decimal" min="0" step="1" placeholder="每月上限（GB，0 表示不限制）" value="' + (cfg.gb || "") + '">' +
      '<input id="qWarn" type="number" inputmode="numeric" min="1" max="100" step="5" placeholder="接近阈值（%）" value="' + cfg.warn + '" style="margin-top:10px">' +
      '<div class="btns"><button class="btn gray" id="qCancel">取消</button><button class="btn" id="qSave">保存</button></div>' +
      '<div class="muted" id="qStat" style="margin-top:10px;min-height:18px"></div>');
    s.querySelector("#qCancel").onclick = closeSheet;
    s.querySelector("#qSave").onclick = function () {
      var gb = Number(s.querySelector("#qGb").value || 0);
      var warn = Number(s.querySelector("#qWarn").value || 80);
      if (isNaN(gb) || gb < 0) { s.querySelector("#qStat").textContent = "上限需要是 0 或正数"; return; }
      if (isNaN(warn) || warn < 1 || warn > 100) { s.querySelector("#qStat").textContent = "阈值请填 1–100"; return; }
      saveQuotaCfg({ gb: gb, warn: Math.round(warn) });
      _overNotified = false;
      closeSheet();
      toast(gb > 0 ? "已设置 " + gb + " GB 预警" : "已取消流量预警");
      refresh();
    };
  }

  /* ---------------- 交互绑定 ---------------- */
  $("#btnConnect").addEventListener("click", function () {
    var host = normHost($("#host").value) || LOCAL_ADDR;
    var pass = $("#pass").value || "";
    if (!host) { $("#cmsg").textContent = "请输入设备地址"; return; }
    state.host = host; state.pass = pass;
    var btn = this; btn.disabled = true; btn.textContent = "正在连接…";
    $("#cmsg").textContent = "正在验证管理密码…";
    rpc("session", "login", { username: "root", password: pass, timeout: 900 }, GUEST)
      .then(function (v) {
        if (!v || !v.ubus_rpc_session) throw new Error("设备未建立管理会话");
        state.sid = v.ubus_rpc_session;
        try { localStorage.setItem("cpe.host", host); } catch (e) { }
        if (host && host !== LOCAL_ADDR) {
          var pl = loadProfiles();
          if (!pl.some(function (p) { return p.addr === host; })) {
            pl.push({ label: /^https:\/\//i.test(host) ? "https 隧道" : (isPrivateHost(host) ? "局域网地址" : "远程入口"), addr: host });
            saveProfiles(pl);
          }
        }
        $("#cmsg").textContent = "连接成功";
        // 密码只在内存里用于本次会话，登录后立即从输入框清掉
        try { $("#pass").value = ""; } catch (e) { }
        setTimeout(enter, 220);
      })
      .catch(function (e) {
        $("#cmsg").textContent = e.message || "连接失败，请确认手机已连上这台路由器的 Wi-Fi";
        btn.disabled = false; btn.textContent = "连接";
      });
  });

  function enter() {
    $("#connect").hidden = true;
    $("#app").hidden = false;
    refresh();
    readLock();
    loadWifi();
    loadIdentity();
    startTimer();
    firmwareProbe();
  }

  // 换到别的同型号机器时先探一下固件接口，避免界面一片空白却不说原因
  function firmwareProbe() {
    rpc("sios", "overview", {})
      .then(function (v) {
        try { localStorage.setItem("cpe.fw", "sios"); } catch (e) { }
      })
      .catch(function () {
        try { localStorage.setItem("cpe.fw", "plain"); } catch (e) { }
        toast("这台设备没运行 Sios 看板固件，部分数据读不到");
      });
  }

  function startTimer() {
    if (state.timer) clearInterval(state.timer);
    if (state.interval > 0) state.timer = setInterval(function () { refresh(); }, state.interval);
  }

  $$("nav.tabbar button").forEach(function (b) {
    b.addEventListener("click", function () {
      $$("nav.tabbar button").forEach(function (x) { x.classList.remove("on"); });
      this.classList.add("on");
      var go = this.dataset.go;
      $$(".tab").forEach(function (t) { t.classList.toggle("on", t.dataset.tab === go); });
      window.scrollTo({ top: 0, behavior: "smooth" });
      if (go === "wifi") loadWifi();
      if (go === "lockband" && !state.lock) readLock();
      if (go === "device") { refresh(); loadIdentity(); }
    });
  });

  $("#btnReload").addEventListener("click", function () { refresh(); toast("已刷新"); });
  $("#selInterval").addEventListener("change", function () {
    state.interval = Number(this.value); startTimer(); toast("刷新间隔已更新");
  });

  $("#btnLockRefresh").addEventListener("click", function () { readLock(); toast("正在读取锁定配置"); });
  $("#btnUnlock").addEventListener("click", unlockAll);
  $("#btnBandApply").addEventListener("click", function () { applyBandLock(false); });
  $("#btnBandAuto").addEventListener("click", function () { applyBandLock(true); });
  $("#btnCellApply").addEventListener("click", applyCellLock);

  $("#swFlight").addEventListener("click", function () {
    var on = !this.classList.contains("on");
    this.classList.toggle("on", on);
    call("mobile_network_save", { action: "flight", flight: on })
      .then(function () { toast(on ? "已开启飞行模式" : "已关闭飞行模式"); setTimeout(refresh, 2000); })
      .catch(function (e) { toast(e.message || "切换失败"); refresh(); });
  });

  $("#selRat").addEventListener("change", function () {
    var v = this.value;
    call("mobile_network_save", { action: "rat", rat: v })
      .then(function () { toast("驻网策略已应用，正在重新拨号"); setTimeout(refresh, 4000); })
      .catch(function (e) { toast(e.message || "切换失败"); refresh(); });
  });

  /* ---------------- AT 预设与执行 ---------------- */
  var AT_PRESETS = [
    { g: "模组信息", items: [
      ["ATI", "模组型号"], ["AT+CGMI", "厂商"], ["AT+CGMM", "模块名"], ["AT+CGMR", "固件版本"], ["AT+CGSN", "IMEI"] ] },
    { g: "网络注册", items: [
      ["AT+COPS?", "当前运营商"], ["AT+CREG?", "2G/3G 注册"], ["AT+CEREG?", "4G 注册"], ["AT+C5GREG?", "5G 注册"],
      ["AT+CGREG?", "GPRS 注册"], ["AT+CGATT?", "附着状态"], ["AT+CGACT?", "PDP 状态"] ] },
    { g: "信号与小区", items: [
      ["AT+CSQ", "信号强度"], ["AT+CESQ", "信号质量"], ["AT+ECELL", "服务小区"] ] },
    { g: "卡与配置", items: [
      ["AT+CPIN?", "SIM 卡状态"], ["AT+CGDCONT?", "APN 配置"], ["AT+CFUN?", "功能模式"],
      ["AT+CEER", "最近错误原因"], ["AT+CMEE?", "错误提示格式"] ] }
  ];

  function renderAtPresets() {
    var dl = $("#atList");
    if (dl) {
      dl.innerHTML = AT_PRESETS.map(function (grp) {
        return grp.items.map(function (it) {
          return '<option value="' + esc(it[0]) + '">' + esc(it[0] + " · " + it[1]) + '</option>';
        }).join("");
      }).join("");
    }
  }
  renderAtPresets();

  function atPickList() {
    var h = "";
    AT_PRESETS.forEach(function (grp) {
      h += '<div class="atg">' + esc(grp.g) + '</div><div class="atl">';
      grp.items.forEach(function (it) {
        h += '<div class="atli" data-at="' + esc(it[0]) + '"><code>' + esc(it[0]) +
          '</code><span>' + esc(it[1]) + '</span></div>';
      });
      h += '</div>';
    });
    return h;
  }
  function openAtPicker() {
    var s = openSheet('<h3>选择 AT 指令</h3><div class="atpick">' + atPickList() + '</div>' +
      '<div class="btns"><button class="btn gray" id="apClose">取消</button></div>');
    s.querySelector("#apClose").onclick = closeSheet;
    s.querySelector(".atpick").addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest("[data-at]") : null;
      if (!b) return;
      $("#atCmd").value = b.getAttribute("data-at");
      closeSheet();
      toast("已填入，点发送即可执行");
    });
  }

  function sendAt(cmd, btn) {
    if (!cmd) return;
    $("#atCmd").value = cmd;
    $("#atOut").value = "发送中…";
    call("modem_at", { command: cmd, section: "air6" })
      .then(function (d) {
        var raw = d && (d.response !== undefined ? d.response : (d.output !== undefined ? d.output : d.lines));
        var text = "";
        if (Array.isArray(raw)) text = raw.join("\n");
        else if (typeof raw === "string") text = raw;
        text = String(text || "").replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
        $("#atOut").value = "› " + cmd + "\n\n" + (text || "无输出");
      })
      .catch(function (e) {
        $("#atOut").value = "› " + cmd + "\n\n失败：" + (e.message || "AT 通道不可用");
        toast(e.message || "AT 通道不可用");
      });
  }

  if ($("#btnAtPick")) $("#btnAtPick").addEventListener("click", openAtPicker);
  if ($("#atCmd")) {
    $("#atCmd").addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); sendAt((this.value || "").trim(), null); this.blur(); }
    });
  }
  $("#btnAt").addEventListener("click", function () { sendAt(($("#atCmd").value || "").trim(), null); });
  $("#btnAtClear").addEventListener("click", function () { $("#atOut").value = ""; });

  $("#btnReboot").addEventListener("click", function () {
    if (!confirm("确定重启路由器？网络会中断约 1 分钟。")) return;
    call("system_reboot").then(function () { toast("重启指令已下发"); }).catch(function (e) { toast(e.message); });
  });

  $("#rowApn").addEventListener("click", openApnSheet);
  if ($("#rowDevice")) $("#rowDevice").addEventListener("click", openDeviceSheet);
  $("#rowQuota").addEventListener("click", openQuotaSheet);
  $("#rowSms").addEventListener("click", openSmsSheet);
  $("#rowLog").addEventListener("click", openLogSheet);
  $("#rowDiag").addEventListener("click", openDiagSheet);
  if ($("#rowRemote")) $("#rowRemote").addEventListener("click", function () {
    if (state.netdump) { openRemoteSheet(); return; }
    refresh().then(openRemoteSheet, openRemoteSheet);
  });
  if ($("#rowQuotaWarn")) $("#rowQuotaWarn").addEventListener("click", openQuotaWarnSheet);
  if ($("#btnSpDiag")) $("#btnSpDiag").addEventListener("click", openDiagSheet);
  $("#rowOta").addEventListener("click", openOtaSheet);
  $("#rowLogout").addEventListener("click", function () {
    if (!confirm("断开后需要重新输入密码连接。")) return;
    state.sid = ""; $("#app").hidden = true; $("#connect").hidden = false;
    $("#btnConnect").disabled = false; $("#btnConnect").textContent = "连接";
  });

  /* ---------------- 子页面 ---------------- */
  function openApnSheet() {
    call("mobile_network_status").then(function (m) {
      var s = openSheet(
        '<h3>接入点 APN</h3>' +
        '<div class="muted" style="margin-bottom:12px">修改后需要重连蜂窝网络。</div>' +
        '<input id="apnVal" type="text" value="' + esc(m.currentApn || m.apn || "") + '" placeholder="例如 cmiot5g">' +
        '<div class="btns"><button class="btn gray" id="apnCancel">取消</button>' +
        '<button class="btn" id="apnSave">保存</button></div>'
      );
      s.querySelector("#apnCancel").onclick = closeSheet;
      s.querySelector("#apnSave").onclick = function () {
        var v = s.querySelector("#apnVal").value.trim();
        if (!v) { toast("请填写 APN"); return; }
        call("mobile_network_save", { action: "profile", automatic: false, apn: v, iptype: String(m.iptype || "3") })
          .then(function () { closeSheet(); toast("APN 已保存，正在重新拨号"); setTimeout(refresh, 4000); })
          .catch(function (e) { toast(e.message || "保存失败"); });
      };
    }).catch(function (e) { toast(e.message); });
  }

  function openDeviceSheet() {
    Promise.all([
      call("device_identity").catch(function () { return null; }),
      call("overview").catch(function () { return null; }),
      call("ota_status").catch(function () { return null; }),
      call("cellular", { modem: "air6" }).catch(function () { return null; })
    ]).then(function (r) {
      var id = r[0] || {}, ov = r[1] || {}, ota = r[2] || {}, cell = r[3] || {};
      var b = ov.board || {};
      var rel = b.release || {};
      var rad = (cell && cell.radio) || {};
      var sub = rad.subscription || {};
      var sysOv2 = (ov && ov.system) || {};
      var rates = sysOv2.rates || {};
      var rows = [
        ["设备型号", b.model || "SoftBank Air6"],
        ["主机名", b.hostname || "—"],
        ["系统版本", rel.description || ota.currentLabel || "—"],
        ["内核", b.kernel || "—"],
        ["IMEI", id.imei || "—"],
        ["序列号", id.serial || "—"],
        ["LAN MAC", id.lan_mac || "—"],
        ["WAN MAC", id.wan_mac || "—"],
        ["运行时长", fmtUptime(num(sysOv2.uptime !== undefined ? sysOv2.uptime : ov.uptime))]
      ];
      function mbps(bps) {
        var v = num(bps);
        if (v === null) return "—";
        var m = v * 8 / 1e6;
        return (m >= 100 ? m.toFixed(0) : m.toFixed(1)) + " Mbps";
      }
      var simRows = [
        ["SIM 状态", rad.simReady === true ? "已就绪" : (rad.simReady === false ? "未检测到 SIM" : "—")],
        ["运营商", rad.operator || "—"],
        ["网络制式", rad.networkGeneration || "—"],
        ["接入点 APN", sub.apn || "—"],
        ["签约下行", num(sub.dlKbps) === null ? "—" : (num(sub.dlKbps) / 1000).toFixed(0) + " Mbps"],
        ["签约上行", num(sub.ulKbps) === null ? "—" : (num(sub.ulKbps) / 1000).toFixed(0) + " Mbps"]
      ];
      var speedRows = [
        ["实时下行", mbps(rates.downloadBytesPerSecond)],
        ["实时上行", mbps(rates.uploadBytesPerSecond)],
        ["今日流量", fmtBytes(num((sysOv2.traffic || {}).todayBytes))],
        ["本月流量", fmtBytes(num((sysOv2.traffic || {}).monthBytes))]
      ];
      function card(title, list) {
        return '<div class="k" style="margin:16px 4px 8px">' + title + '</div><div class="card tight">' +
          list.map(function (x) {
            return '<div class="li"><div class="grow">' + x[0] + '</div><div class="r num">' + esc(x[1]) + '</div></div>';
          }).join("") + '</div>';
      }
      openSheet('<h3>设备信息</h3>' + card("设备", rows) + card("SIM 卡", simRows) + card("速率", speedRows) +
        '<div class="btns"><button class="btn gray" id="dsClose">关闭</button></div>')
        .querySelector("#dsClose").onclick = closeSheet;
    }).catch(function (e) { toast(e.message); });
  }

  function openQuotaSheet() {
    call("overview").then(function (ov) {
      var t = ((ov && ov.system) || {}).traffic || {};
      var rows = [
        ["今日下行", fmtBytes(num(t.todayDownBytes))],
        ["今日上行", fmtBytes(num(t.todayUpBytes))],
        ["今日合计", fmtBytes(num(t.todayBytes))],
        ["本月下行", fmtBytes(num(t.monthDownBytes))],
        ["本月上行", fmtBytes(num(t.monthUpBytes))],
        ["本月合计", fmtBytes(num(t.monthBytes))]
      ];
      var html = '<h3>流量统计</h3><div class="card tight">' + rows.map(function (x) {
        return '<div class="li"><div class="grow">' + x[0] + '</div><div class="r num">' + x[1] + '</div></div>';
      }).join("") + '</div>';
      var extra = [];
      if (t.nextMonthlyReset) extra.push("下次月结 " + t.nextMonthlyReset);
      if (t.startedDate) extra.push("统计起始 " + t.startedDate);
      if (extra.length) html += '<div class="muted" style="margin:10px 4px">' + esc(extra.join(" · ")) + '</div>';
      html += '<div class="btns"><button class="btn gray" id="qsClose">关闭</button></div>';
      openSheet(html).querySelector("#qsClose").onclick = closeSheet;
    }).catch(function (e) { toast(e.message || "读取失败"); });
  }

  function openSmsSheet() {
    var s = openSheet('<h3>短信</h3><div id="smsBox"><div class="muted">读取中…</div></div>' +
      '<div class="btns"><button class="btn ghost" id="smsNew">写短信</button><button class="btn gray" id="smsClose">关闭</button></div>');
    s.querySelector("#smsClose").onclick = closeSheet;
    s.querySelector("#smsNew").onclick = function () {
      var w = openSheet('<h3>发送短信</h3><input id="smsTo" type="text" placeholder="对方号码" style="margin-bottom:10px">' +
        '<input id="smsBody" type="text" placeholder="内容">' +
        '<div class="btns"><button class="btn gray" id="smsCancel">取消</button><button class="btn" id="smsSend">发送</button></div>');
      w.querySelector("#smsCancel").onclick = closeSheet;
      w.querySelector("#smsSend").onclick = function () {
        var to = w.querySelector("#smsTo").value.trim(), body = w.querySelector("#smsBody").value;
        if (!to || !body) { toast("请填写号码和内容"); return; }
        call("sms_send", { recipient: to, content: body, section: "air6" })
          .then(function () { closeSheet(); toast("已发送"); })
          .catch(function (e) { toast(e.message || "发送失败"); });
      };
    };
    call("sms_list", { section: "air6" }).then(function (d) {
      var recv = d.recv || d.messages || [];
      if (!recv.length) { s.querySelector("#smsBox").innerHTML = '<div class="muted" style="text-align:center;padding:16px">没有短信</div>'; return; }
      s.querySelector("#smsBox").innerHTML = recv.slice(0, 30).map(function (m) {
        return '<div class="li" style="display:block"><div style="display:flex;gap:8px;align-items:center">' +
          '<b style="font-size:13.5px">' + esc(m.sender || m.number || "未知") + '</b>' +
          '<span class="muted" style="margin-left:auto;font-size:11.5px">' + esc(m.time || m.timestamp || "") + '</span></div>' +
          '<div class="muted" style="margin-top:5px;color:var(--ink)">' + esc(m.content || m.text || "") + '</div></div>';
      }).join("");
    }).catch(function (e) {
      var msg = e.message || "短信不可用";
      var hint = /SIM|识别|initializing/i.test(msg) ? "这是模组的短信通道状态，不影响上网、信号与锁频。" : "";
      s.querySelector("#smsBox").innerHTML = '<div class="muted" style="text-align:center;padding:16px;line-height:1.7">' + esc(msg) +
        (hint ? '<br><span style="font-size:11.5px;opacity:.75">' + esc(hint) + '</span>' : '') + '</div>' +
        '<div class="btns"><button class="btn ghost" id="smsRetry">重新读取</button></div>';
      var rb = s.querySelector("#smsRetry");
      if (rb) rb.onclick = function () { closeSheet(); openSmsSheet(); };
    });
  }

  function openLogSheet() {
    var s = openSheet('<h3>系统日志</h3><div class="muted" style="margin-bottom:8px">设备最近的内核与系统记录。</div>' +
      '<textarea id="logBox" readonly style="min-height:300px">读取中…</textarea>' +
      '<div class="btns"><button class="btn ghost" id="lgRefresh">刷新</button><button class="btn gray" id="lgClose">关闭</button></div>');
    s.querySelector("#lgClose").onclick = closeSheet;
    function load() {
      var box = s.querySelector("#logBox");
      box.value = "读取中…";
      call("system_log", { lines: 200 }).then(function (d) {
        var e = (d && d.entries) || null, text = "";
        if (Array.isArray(e)) {
          text = e.map(function (r) {
            var t = r.time ? new Date(Number(r.time)).toTimeString().slice(0, 8) : "";
            var lv = r.level !== undefined ? "[" + r.level + "]" : "";
            return (t ? t + " " : "") + lv + (r.source ? "[" + r.source + "] " : "") + (r.message || "");
          }).join("\n");
        } else if (typeof d === "string") {
          text = d;
        } else if (d) {
          var x = d.log || d.text || d.lines || "";
          text = Array.isArray(x) ? x.join("\n") : String(x);
        }
        box.value = text || "暂无日志";
      }).catch(function (err) { box.value = "读取失败：" + (err.message || ""); });
    }
    load();
    s.querySelector("#lgRefresh").onclick = load;
  }

  /* ---------------- 诊断与报告导出 ---------------- */
  var DIAG_PLAN = [["local", "本机网络"], ["ipv4", "IPv4 主目标"], ["dns", "域名解析"], ["https", "网页访问"]];

  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function stampNow() {
    var d = new Date();
    return "" + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + "-" +
      pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
  }
  function timeText(ms) {
    var d = new Date(Number(ms));
    if (isNaN(d.getTime())) return "—";
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " +
      pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
  }
  function dash(v) { return (v === undefined || v === null || v === "" || v === "—") ? "—" : String(v); }

  function ifaceSummary(dump) {
    var list = (dump && dump.interface) || [], rows = [];
    for (var i = 0; i < list.length; i++) {
      var it = list[i] || {};
      var name = String(it.interface || "");
      if (!name) continue;
      if (!/^(wan|eth|modem|wwan|usb|pppoe|apncl|lan|br-)/i.test(name)) continue;
      var v4 = "", a = it["ipv4-address"] || [];
      if (a.length && a[0] && a[0].address) v4 = a[0].address + (a[0].mask ? "/" + a[0].mask : "");
      rows.push({ name: name, up: it.up === true, proto: it.proto || "", addr: v4, device: it.l3_device || it.device || "" });
    }
    return rows;
  }

  function logEntries(d) {
    if (!d) return [];
    if (Array.isArray(d)) return d;
    if (typeof d === "string") return d.split("\n").filter(function (x) { return x; }).map(function (x) { return { message: x }; });
    var e = d.entries;
    if (Array.isArray(e)) return e;
    var x = d.log || d.text || d.lines;
    if (Array.isArray(x)) return x.map(function (v) { return typeof v === "string" ? { message: v } : v; });
    if (typeof x === "string") return x.split("\n").filter(function (y) { return y; }).map(function (y) { return { message: y }; });
    return [];
  }
  function logLine(r) {
    if (typeof r === "string") return r;
    var t = r.time ? new Date(Number(r.time)).toTimeString().slice(0, 8) : "";
    var lv = r.level !== undefined ? "[" + r.level + "]" : "";
    return (t ? t + " " : "") + lv + (r.source ? "[" + r.source + "] " : "") + (r.message || "");
  }

  function wirelessRows() {
    return call("wireless").then(function (d) {
      var rows = Array.isArray(d) ? d : ((d && (d.data || d.profiles || d.radios)) || []);
      LAST_WIFI = rows;
      return rows;
    }).catch(function () { return []; });
  }

  function runConnectivity() {
    var out = [], i = 0;
    return new Promise(function (resolve) {
      function step() {
        if (i >= DIAG_PLAN.length) { resolve(out); return; }
        var p = DIAG_PLAN[i++];
        call("diagnostic_run", { id: p[0] }).then(function (r) {
          var ok = !(r && r.passed === false);
          var txt = ok ? "正常" : (r && r.outcome === "unreachable" ? "不可达" : (r && r.outcome === "timeout" ? "超时" : "异常"));
          if (r && r.rtt_ms !== undefined && ok) txt += " · " + Math.round(r.rtt_ms) + " ms";
          if (r && r.loss_pct > 0) txt += " · 丢包 " + r.loss_pct + "%";
          out.push({ id: p[0], name: p[1], ok: ok, text: txt });
        }).catch(function (e) {
          out.push({ id: p[0], name: p[1], ok: false, text: e.message || "失败" });
        }).then(step);
      }
      step();
    });
  }

  function collectSnapshot() {
    return Promise.all([
      call("overview", { clients_only: "0" }).catch(function () { return null; }),
      call("cellular", { modem: "air6" }).catch(function () { return null; }),
      call("mobile_network_status").catch(function () { return null; }),
      call("aggregation").catch(function () { return null; }),
      call("device_identity").catch(function () { return null; }),
      rpc("network.interface", "dump", {}).catch(function () { return null; }),
      call("system_log", { lines: 60 }).catch(function () { return null; }),
      wirelessRows(),
      runConnectivity()
    ]).then(function (r) {
      return {
        ov: r[0], cell: r[1], mnet: r[2], agg: r[3], ident: r[4],
        dump: r[5], log: r[6], wifi: r[7], conn: r[8],
        _ifs: ifaceSummary(r[5]), at: Date.now(), host: hostOfState()
      };
    });
  }

  function buildChecks(s) {
    var ov = s.ov || {}, cell = s.cell || {};
    var radio = cell.radio || ov.radio || {};
    var sv = serving(cell) || {};
    var sys = ov.system || {}, mem = sys.memory || {};
    var mnet = s.mnet || {}, agg = s.agg || {};
    var out = [];
    function add(ok, title, detail) { out.push({ ok: ok, title: title, detail: detail || "" }); }

    add(s.ov ? true : false, "管理接口", s.ov ? "设备 ubus 接口响应正常" : "overview 无响应，面板数据可能不完整");

    var op = radio.operator || sv.operator || "";
    add(op ? true : false, "蜂窝注册", op ? "已注册到 " + op : "未注册（无可用 SIM 或当前位置无信号）");

    var rsrp = num(sv.rsrp), sinr = num(sv.sinr);
    var sigOk = rsrp !== null && rsrp > -105;
    add(rsrp === null ? null : sigOk, "信号强度",
      rsrp === null ? "设备未上报 RSRP"
        : ("RSRP " + rsrp + " dBm · SINR " + (sinr === null ? "—" : sinr + " dB") + (sigOk ? "" : "（偏弱，建议调整摆放位置或天线朝向）")));

    var wan = wanIpFromDump(s.dump, ov);
    add(wan && wan !== "—" ? true : false, "蜂窝地址", wan && wan !== "—" ? "地址 " + wan : "未取到蜂窝地址（未插卡或拨号未完成）");

    add(null, "网络制式", (mnet && mnet.rat !== undefined) ? ratLabel(mnet.rat) : "设备未上报");

    var cars = (cell.radio && cell.radio.carriers) || radio.carriers || [];
    var bwSum = 0, bw5 = 0, c5 = 0;
    for (var i = 0; i < cars.length; i++) {
      var ca0 = cars[i] || {};
      if (ca0.active === false) continue;
      var bw = Number(ca0.dlBandwidthMHz || 0);
      bwSum += bw;
      if (/n/i.test(String(ca0.band || ""))) { bw5 += bw; c5++; }
    }
    add(cars.length ? (bw5 >= 100) : null, "5G 带宽",
      cars.length ? ("5G 载波 " + c5 + " 个 · 下行合计 " + bw5 + " MHz" + (bw5 >= 100 ? "" : "（未跑满 100 MHz，检查频段与信道）")) : "无载波信息");

    add(agg && agg.supported !== undefined ? (agg.enabled === true) : null, "载波聚合",
      agg && agg.supported !== undefined
        ? (agg.supported ? (agg.enabled ? "已启用 · 下行合计 " + bwSum + " MHz" : "设备支持但未启用") : "当前不支持")
        : "设备未提供聚合接口");

    var ifs = s._ifs || [], wanUp = 0, lanUp = 0, wiredIp = "";
    for (var j = 0; j < ifs.length; j++) {
      var f = ifs[j];
      if (/^(wan|pppoe|apncl|modem)/i.test(f.name)) {
        if (f.up) {
          wanUp++;
          if (f.addr && /^\d+\./.test(f.addr) && !/^(10\.|100\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(f.addr)) wiredIp = f.addr;
        }
      } else if (/^(eth|lan|br-|usb)/i.test(f.name) && f.up) lanUp++;
    }
    add(ifs.length ? (wanUp > 0) : null, "外网接口",
      ifs.length ? ("上行在线 " + wanUp + " 个 · 下行在线 " + lanUp + " 个" + (wiredIp ? " · 有线上行地址 " + wiredIp : "")) : "设备未提供接口信息");

    var wf = s.wifi || [];
    if (wf.length) {
      var parts = [], off = [], plain = [], secList = [];
      for (var k = 0; k < wf.length; k++) {
        var r = wf[k], nm = bandLabel(r.band);
        var on = r.enabled === true && r.region_blocked !== true;
        parts.push(nm + (on ? " 开" : " 关"));
        if (!on) off.push(nm);
        if (on && (!r.security || r.security === "none" || r.security === "owe")) plain.push(nm);
        if (r.security && secList.indexOf(r.security) < 0) secList.push(r.security);
      }
      add(off.length === 0, "Wi-Fi 频段", parts.join(" · ") + (off.length ? "（" + off.join("、") + " 未开启）" : ""));
      add(plain.length === 0, "Wi-Fi 安全", plain.length
        ? (plain.join("、") + " 为开放网络，任何人可直连")
        : ("已加密 · " + secList.map(function (v) { return SEC_LABELS[v] || v; }).join(" / ")));
    } else {
      add(null, "Wi-Fi 频段", "未读取到无线信息");
    }

    var t1 = num(radio.temperature), t2 = num(sys.temperature);
    var tMax = Math.max(t1 === null ? -99 : t1, t2 === null ? -99 : t2);
    add(tMax > -99 ? (tMax < 75) : null, "温度",
      tMax > -99 ? ("模组 " + (t1 === null ? "—" : t1.toFixed(1)) + " °C · 主板 " + (t2 === null ? "—" : t2.toFixed(1)) + " °C" + (tMax < 75 ? "" : "（偏高，注意散热）")) : "设备未上报温度");

    var mp = num(mem.usedPercent);
    add(mp === null ? null : (mp < 85), "内存占用",
      mp === null ? "设备未上报内存占用"
        : (mp.toFixed(0) + "% · " + fmtBytes(num(mem.usedBytes)) + " / " + fmtBytes(num(mem.totalBytes))));

    var lg = logEntries(s.log), eN = 0, wN = 0;
    for (var m = 0; m < lg.length; m++) {
      var lv = String((lg[m] && lg[m].level) === undefined ? "" : lg[m].level);
      if (/^(3|err|error)$/i.test(lv)) eN++;
      else if (/^(4|warn|warning)$/i.test(lv)) wN++;
    }
    add(lg.length ? (eN === 0) : null, "系统日志",
      lg.length ? ("近 " + lg.length + " 条 · 错误 " + eN + " · 警告 " + wN) : "未读取到系统日志");

    var devs = (ov.lan && ov.lan.devices) || [];
    add(null, "在线设备", devs.length ? (devs.length + " 台接入") : "暂无设备接入");

    var cn = s.conn || [];
    for (var n = 0; n < cn.length; n++) add(cn[n].ok, "连通性 · " + cn[n].name, cn[n].text);

    return out;
  }

  function reportHtml(s, checks) {
    var ov = s.ov || {}, cell = s.cell || {};
    var radio = cell.radio || ov.radio || {};
    var sv = serving(cell) || {};
    var sys = ov.system || {}, mem = sys.memory || {};
    var mnet = s.mnet || {}, tr = sys.traffic || {};
    var cars = (cell.radio && cell.radio.carriers) || radio.carriers || [];
    var devs = (ov.lan && ov.lan.devices) || [];
    var ifs = s._ifs || [], wf = s.wifi || [];
    var lg = logEntries(s.log).slice(-40);

    var hs = function (v) { return esc(dash(v)); };
    function line(k, v) { return "<tr><th>" + esc(k) + "</th><td>" + hs(v) + "</td></tr>"; }

    var okN = 0, badN = 0, unN = 0, cl = [];
    for (var i = 0; i < checks.length; i++) {
      var c = checks[i];
      if (c.ok === true) okN++; else if (c.ok === false) badN++; else unN++;
      var col = c.ok === true ? "#00d68f" : (c.ok === false ? "#ff4d4f" : "#ffb020");
      var mk = c.ok === true ? "✓" : (c.ok === false ? "!" : "·");
      cl.push('<div class="k"><span class="dot" style="background:' + col + '">' + mk + "</span>" +
        "<div><b>" + esc(c.title) + "</b><span>" + esc(c.detail) + "</span></div></div>");
    }

    var carRows = "";
    for (var j = 0; j < cars.length; j++) {
      var ca = cars[j] || {};
      carRows += line("载波 " + (j + 1), (ca.band || "—") + (ca.active === false ? "（未激活）" : "") +
        " · " + dash(ca.role || "") + " · PCI " + dash(ca.pci) + " · " + dash(ca.dlBandwidthMHz) + " MHz" +
        (ca.channel ? " · ARFCN " + dash(ca.channel) : ""));
    }
    if (!carRows) carRows = line("载波", "无载波信息");

    var ifRows = "";
    for (var k = 0; k < ifs.length; k++) {
      var f = ifs[k];
      ifRows += line(f.name, (f.up ? "在线" : "离线") + (f.proto ? " · " + f.proto : "") + (f.addr ? " · " + f.addr : ""));
    }
    if (!ifRows) ifRows = line("接口", "无接口信息");

    var wfRows = "";
    for (var n = 0; n < wf.length; n++) {
      var r = wf[n];
      wfRows += line(bandLabel(r.band), (r.enabled === true ? "开启" : "关闭") +
        (r.region_blocked ? "（本地区停用）" : "") + " · " + dash(r.ssid) +
        " · " + (SEC_LABELS[r.security] || r.security || "开放") +
        (r.channel ? " · 信道 " + r.channel : "") +
        (r.mlo_enabled ? " · MLO 已启用" : "") +
        (r.bandwidth || r.htmode ? " · " + dash(r.bandwidth || r.htmode) : ""));
    }
    if (!wfRows) wfRows = line("无线", "无无线信息");

    var devRows = "";
    for (var p = 0; p < devs.length; p++) {
      var dv = devs[p] || {};
      devRows += line(dash(dv.name || dv.hostname || dv.mac), dash(dv.ip || dv.ipv4 || dv.address) + (dv.mac ? " · " + dv.mac : ""));
    }
    if (!devRows) devRows = line("设备", "暂无接入设备");

    var logText = lg.map(logLine).join("\n") || "无日志";
    var raw = JSON.stringify({
      ov: s.ov, cell: s.cell, mnet: s.mnet, agg: s.agg, ident: s.ident,
      interfaces: s._ifs, wifi: s.wifi, connectivity: s.conn
    }).slice(0, 9000);

    var css = 'body{margin:0;padding:24px 20px 40px;background:#080c10;color:#e9f0f7;font:14px/1.65 -apple-system,"PingFang SC","Helvetica Neue",Arial,sans-serif}' +
      '.wrap{max-width:780px;margin:0 auto}' +
      'h1{font-size:20px;margin:0 0 4px;letter-spacing:-.03em}' +
      '.sub{color:#7d8b99;font-size:12.5px;margin-bottom:16px}' +
      '.card{background:#101820;border-radius:14px;padding:16px 18px;margin-bottom:13px;border:1px solid rgba(255,255,255,.07)}' +
      '.card h2{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:#4d5a67;margin:0 0 10px;font-weight:700}' +
      'table{width:100%;border-collapse:collapse}' +
      'th{text-align:left;font-weight:600;color:#7d8b99;width:36%;padding:4px 8px 4px 0;vertical-align:top;font-size:12.5px}' +
      'td{padding:4px 0;word-break:break-all;font-size:12.5px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}' +
      '.k{display:flex;align-items:flex-start;gap:9px;padding:7px 0;border-bottom:1px solid rgba(255,255,255,.07)}' +
      '.k:last-child{border-bottom:0}' +
      '.dot{width:16px;height:16px;border-radius:50%;flex:0 0 16px;margin-top:2px;color:#04120d;font-size:11px;line-height:16px;text-align:center;font-weight:700}' +
      '.k b{font-weight:600;font-size:13.5px}.k span{display:block;color:#7d8b99;font-size:12px}' +
      '.sum{display:flex;gap:12px;margin-bottom:6px}' +
      '.sum div{flex:1;text-align:center;background:rgba(255,255,255,.04);border-radius:10px;padding:9px 0}' +
      '.sum b{display:block;font-size:18px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}' +
      '.sum i{font-style:normal;font-size:11px;color:#4d5a67;letter-spacing:.06em}' +
      'pre{background:#0d141b;color:#c7d3de;border:1px solid rgba(255,255,255,.07);border-radius:10px;padding:12px;overflow:auto;font-size:11px;line-height:1.5;white-space:pre-wrap;word-break:break-all}' +
      '.foot{color:#4d5a67;font-size:11.5px;text-align:center;margin-top:16px}';

    return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>SoftBank Air6 诊断报告 ' + esc(stampNow()) + "</title><style>" + css + "</style></head><body><div class='wrap'>" +
      "<h1>SoftBank Air6 诊断报告</h1>" +
      "<div class='sub'>" + esc(timeText(s.at)) + " · 设备 " + esc(bareHost(s.host)) + " · CPE数据看板 iOS 1.0</div>" +
      "<div class='card'><h2>体检结论</h2><div class='sum'>" +
      "<div><b style='color:#00d68f'>" + okN + "</b><i>正常</i></div>" +
      "<div><b style='color:#ff4d4f'>" + badN + "</b><i>异常</i></div>" +
      "<div><b style='color:#ffb020'>" + unN + "</b><i>需确认</i></div></div>" + cl.join("") + "</div>" +
      "<div class='card'><h2>设备</h2><table>" +
      line("型号", (ov.board && (ov.board.model || ov.board.name)) || (s.ident && (s.ident.model || s.ident.board)) || "SoftBank Air6") +
      line("固件版本", (ov.board && ov.board.release && (ov.board.release.version || ov.board.release.description)) || "—") +
      line("启动槽", (s.ident && (s.ident.bootSlot || s.ident.slot)) || "—") +
      line("运行时长", fmtUptime(num(sys.uptime || radio.uptime))) +
      line("CPU / 内存", dash(num(sys.cpu) === null ? "—" : num(sys.cpu).toFixed(0) + " %") + " / " + dash(mem.usedPercent === undefined ? "—" : Number(mem.usedPercent).toFixed(0) + " %")) +
      line("主机名", (s.ident && s.ident.hostname) || "—") +
      "</table></div>" +
      "<div class='card'><h2>蜂窝</h2><table>" +
      line("注册状态", (radio.operator || sv.operator) ? ("已注册 · " + (radio.operator || sv.operator)) : "未注册") +
      line("网络制式", (mnet && mnet.rat !== undefined) ? ratLabel(mnet.rat) : "—") +
      line("服务小区", (sv.band || "—") + " · PCI " + dash(sv.pci) + " · TAC " + dash(sv.tac) + " · 小区 " + dash(sv.cellId)) +
      line("ARFCN", dash(sv.channel || sv.arfcn)) +
      line("RSRP / RSRQ / SINR", dash(num(sv.rsrp) === null ? "—" : num(sv.rsrp) + " dBm") + " / " + dash(num(sv.rsrq) === null ? "—" : num(sv.rsrq) + " dB") + " / " + dash(num(sv.sinr) === null ? "—" : num(sv.sinr) + " dB")) +
      line("APN", (mnet && (mnet.currentApn || mnet.apn)) || "—") +
      line("蜂窝地址", wanIpFromDump(s.dump, ov)) +
      line("今日上行 / 下行", fmtBytes(num(tr.todayUpBytes)) + " / " + fmtBytes(num(tr.todayDownBytes))) +
      line("本月上行 / 下行", fmtBytes(num(tr.monthUpBytes)) + " / " + fmtBytes(num(tr.monthDownBytes))) +
      carRows + "</table></div>" +
      "<div class='card'><h2>网络接口</h2><table>" + ifRows + "</table></div>" +
      "<div class='card'><h2>Wi-Fi</h2><table>" + wfRows + "</table></div>" +
      "<div class='card'><h2>接入设备（" + devs.length + "）</h2><table>" + devRows + "</table></div>" +
      "<div class='card'><h2>系统日志（最近 " + lg.length + " 条）</h2><pre>" + esc(logText) + "</pre></div>" +
      "<div class='card'><h2>原始数据</h2><pre>" + esc(raw) + "</pre></div>" +
      "<div class='foot'>由 CPE数据看板 iOS 生成 · 数据取自设备本机，未上传任何服务器</div>" +
      "</div></body></html>";
  }

  function reportJson(s, checks) {
    return JSON.stringify({
      app: "CPE数据看板 iOS 1.0",
      host: bareHost(s.host),
      generatedAt: new Date(Number(s.at)).toISOString(),
      checks: checks,
      snapshot: {
        overview: s.ov, cellular: s.cell, mobileNetwork: s.mnet, aggregation: s.agg,
        identity: s.ident, interfaces: s._ifs, wifi: s.wifi,
        connectivity: s.conn, log: logEntries(s.log).slice(-60).map(logLine)
      }
    }, null, 2);
  }

  window.__cpeReportSaved = function (name, ok) {
    if (!ok) toast("报告写入失败：" + (name || ""));
  };

  function saveReport(base, html, jsonText) {
    var native = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.cpeReport);
    if (native) {
      try {
        window.webkit.messageHandlers.cpeReport.postMessage({ name: base + ".html", text: html, share: true });
        window.webkit.messageHandlers.cpeReport.postMessage({ name: base + ".json", text: jsonText, share: false });
        return "native";
      } catch (e) { return null; }
    }
    try {
      var pairs = [[base + ".html", html, "text/html"], [base + ".json", jsonText, "application/json"]];
      for (var i = 0; i < pairs.length; i++) {
        var blob = new Blob([pairs[i][1]], { type: pairs[i][2] + ";charset=utf-8" });
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url; a.download = pairs[i][0];
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        setTimeout(function (u) { return function () { URL.revokeObjectURL(u); }; }(url), 4000);
      }
      return "browser";
    } catch (e) { return null; }
  }

  function openDiagSheet() {
    var s = openSheet("<h3>诊断与报告</h3>" +
      '<div class="muted" style="margin-bottom:10px">逐项体检这台设备，生成可保存、可分享的报告（HTML + JSON）。报告只含运行状态，不含账号密码。</div>' +
      '<div id="dgList"><div class="muted">点「开始诊断」，大约需要 10 秒。</div></div>' +
      '<div class="btns"><button class="btn" id="dgRun">开始诊断</button>' +
      '<button class="btn ghost" id="dgSave" disabled>保存报告</button>' +
      '<button class="btn gray" id="dgClose">关闭</button></div>' +
      '<div class="muted" id="dgStat" style="margin-top:8px;min-height:18px"></div>');
    s.querySelector("#dgClose").onclick = closeSheet;

    var snap = null, checks = null;

    s.querySelector("#dgRun").onclick = function () {
      var btn = s.querySelector("#dgRun"), list = s.querySelector("#dgList"), stat = s.querySelector("#dgStat");
      btn.disabled = true;
      stat.textContent = "正在采集…";
      list.innerHTML = '<div class="muted">正在读取概览、蜂窝、无线、接口与系统日志，并逐项检查连通性…</div>';
      collectSnapshot().then(function (sn) {
        snap = sn; checks = buildChecks(sn);
        var okN = 0, badN = 0;
        list.innerHTML = checks.map(function (c) {
          if (c.ok === true) okN++; else if (c.ok === false) badN++;
          var col = c.ok === true ? "#00d68f" : (c.ok === false ? "#ff4d4f" : "rgba(255,255,255,.12)");
          var fg = c.ok === true ? "#04120d" : "#ffffff";
          var mk = c.ok === true ? "✓" : (c.ok === false ? "!" : "i");
          return '<div class="li"><span style="flex:0 0 18px;width:18px;height:18px;border-radius:50%;' +
            "background:" + col + ';color:' + fg + ';font-size:11px;line-height:18px;text-align:center;font-weight:700">' + mk + "</span>" +
            '<div class="grow"><div style="font-size:14px">' + esc(c.title) + "</div>" +
            '<div class="muted" style="font-size:11px;margin-top:2px">' + esc(c.detail) + "</div></div></div>";
        }).join("");
        stat.textContent = "体检完成：" + okN + " 项正常" + (badN ? " · " + badN + " 项异常" : " · 未发现异常");
        s.querySelector("#dgSave").disabled = false;
        btn.textContent = "重新诊断";
        btn.disabled = false;
      }).catch(function (e) {
        btn.disabled = false;
        stat.textContent = "";
        toast(e.message || "诊断失败");
      });
    };

    s.querySelector("#dgSave").onclick = function () {
      if (!snap) return;
      var base = "SoftBankAir6-诊断-" + stampNow();
      var html = "", json = "";
      try { html = reportHtml(snap, checks); } catch (e) {
        html = "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>SoftBank Air6 诊断报告</title></head><body>" +
          "<h1>SoftBank Air6 诊断报告</h1><pre>" +
          esc(checks.map(function (c) {
            return (c.ok === true ? "[正常] " : (c.ok === false ? "[异常] " : "[信息] ")) + c.title + "：" + c.detail;
          }).join("\n")) + "</pre></body></html>";
      }
      try { json = reportJson(snap, checks); } catch (e2) { json = JSON.stringify({ checks: checks }); }
      var mode = saveReport(base, html, json);
      if (!mode) { toast("保存失败，请重试"); return; }
      toast(mode === "native" ? "报告已生成，选择「存储到文件」或直接分享" : "报告已开始下载");
    };
  }

  function openOtaSheet() {
    call("ota_status").then(function (d) {
      var rows = [
        ["当前版本", d.currentLabel || d.current || "—"],
        ["启动分区", d.bootSlot || "—"],
        ["在线检查", d.online ? "可用" : "不可用"],
        ["更新状态", (d.state && d.state.message) || d.state.phase || "—"]
      ];
      openSheet('<h3>固件更新</h3><div class="card tight">' + rows.map(function (x) {
        return '<div class="li"><div class="grow">' + x[0] + '</div><div class="r">' + esc(x[1]) + '</div></div>';
      }).join("") + '</div><div class="muted" style="margin:10px 4px">固件升级会重启设备，建议在电脑上通过面板操作。</div>' +
        '<div class="btns"><button class="btn gray" id="otClose">关闭</button></div>')
        .querySelector("#otClose").onclick = closeSheet;
    }).catch(function (e) { toast(e.message); });
  }

  /* ---------------- Wi-Fi ---------------- */
  var SEC_LABELS = { none: "开放", owe: "增强开放 OWE", psk2: "WPA2", "sae-mixed": "WPA2/WPA3", sae: "WPA3" };
  function bandLabel(b) { return { "2g": "2.4 GHz", "5g": "5 GHz", "6g": "6 GHz" }[b] || b || "无线"; }
  function hex32() {
    var s = "", i;
    if (window.crypto && crypto.getRandomValues) {
      var a = new Uint8Array(16); crypto.getRandomValues(a);
      for (i = 0; i < 16; i++) s += ("0" + a[i].toString(16)).slice(-2);
      return s;
    }
    for (i = 0; i < 32; i++) s += Math.floor(Math.random() * 16).toString(16);
    return s;
  }

  function waitConfig(id, first, labelEl) {
    var deadline = Date.now() + 90000;
    return new Promise(function (resolve, reject) {
      (function tick(st) {
        var state = st && st.state;
        if (state === "applied" || state === "saved") return resolve({ ok: true, state: state });
        if (state === "unverified") return resolve({ ok: true, state: state });
        if (state === "failed" || state === "partial") return reject(new Error((st && st.message) || "设置未生效"));
        if (Date.now() > deadline) return reject(new Error("等待设备确认超时，请稍后查看无线状态"));
        if (labelEl && st && st.message) labelEl.textContent = st.message;
        setTimeout(function () {
          call("config_status", { id: id }).then(function (n) { tick(n); }).catch(function () { tick(null); });
        }, 1000);
      })(first);
    });
  }

  function loadWifi() {
    var box = $("#wifiList");
    call("wireless").then(function (d) {
      var rows = Array.isArray(d) ? d : ((d && (d.data || d.profiles || d.radios)) || []);
      LAST_WIFI = rows;
      renderSpeedWifi();
      if (!box) return;
      box.innerHTML = rows.map(function (r) {
        var on = r.enabled === true && r.region_blocked !== true;
        var tag = r.region_blocked ? "本地区停用" : (on ? "已开启" : "已关闭");
        return '<div class="li sel" data-band="' + esc(r.band) + '">' +
          '<div class="grow"><div style="font-size:14.5px">' + esc(bandLabel(r.band)) + '</div>' +
          '<div class="muted" style="font-size:11.5px;margin-top:2px">' + esc(r.ssid || "—") +
          ' · ' + esc(SEC_LABELS[r.security] || r.security || "开放") +
          (r.channel ? ' · 信道 ' + esc(String(r.channel)) : '') + '</div></div>' +
          '<span class="badge' + (on ? ' g' : '') + '">' + esc(tag) + '</span>' +
          '<svg class="chev" viewBox="0 0 24 24"><path d="M9 18l6-6-6-6"/></svg></div>';
      }).join("");
    }).catch(function (e) {
      box.innerHTML = '<div class="li"><div class="grow muted">' + esc(e.message || "读取失败") + '</div></div>';
    });
  }

  function openWifiSheet(band) {
    call("wireless").then(function (d) {
      var rows = Array.isArray(d) ? d : ((d && (d.data || d.profiles || d.radios)) || []);
      var r = null;
      for (var i = 0; i < rows.length; i++) if (rows[i].band === band) r = rows[i];
      if (!r) { toast("未找到该频段"); return; }
      if (r.region_blocked) { toast("当前地区停用该频段"); return; }
      var opts = ["psk2", "sae-mixed", "sae", "owe", "none"].map(function (v) {
        return '<option value="' + v + '"' + (r.security === v ? " selected" : "") + '>' + SEC_LABELS[v] + '</option>';
      }).join("");
      var s = openSheet('<h3>' + esc(bandLabel(band)) + ' Wi-Fi</h3>' +
        '<label class="wrow"><span>启用这个频段</span><input id="wEn" type="checkbox"' + (r.enabled ? ' checked' : '') + '></label>' +
        '<div class="muted" style="margin-bottom:12px">关闭后该频段的无线会停止广播，已连设备会掉线；改名或改密码后无线会重启约 20 秒。</div>' +
        '<input id="wSsid" type="text" maxlength="32" value="' + esc(r.ssid || "") + '" placeholder="Wi-Fi 名称">' +
        '<select id="wSec" style="margin-top:10px">' + opts + '</select>' +
        '<input id="wKey" type="password" placeholder="新密码（留空则不修改）" style="margin-top:10px">' +
        '<div class="muted" style="font-size:11.5px;margin-top:6px">密码 8–63 位；WPA3/WPA2 通用建议 10 位以上。</div>' +
        '<div class="btns"><button class="btn gray" id="wCancel">取消</button><button class="btn" id="wSave">保存</button></div>' +
        '<div class="muted" id="wStat" style="margin-top:10px;min-height:18px"></div>');
      var secSel = s.querySelector("#wSec"), keyIn = s.querySelector("#wKey"), stat = s.querySelector("#wStat");
      function syncKey() {
        var open = secSel.value === "none";
        keyIn.disabled = open;
        keyIn.placeholder = open ? "开放网络无需密码" : "新密码（留空则不修改）";
      }
      secSel.onchange = syncKey; syncKey();
      s.querySelector("#wCancel").onclick = closeSheet;
      s.querySelector("#wSave").onclick = function () {
        var ssid = s.querySelector("#wSsid").value.trim();
        var sec = secSel.value;
        var key = keyIn.value;
        var enBox = s.querySelector("#wEn");
        var enabled = !!(enBox && enBox.checked);
        var btn = s.querySelector("#wSave");
        if (!ssid) { toast("请填写 Wi-Fi 名称"); return; }
        if (ssid.length > 32) { toast("名称最多 32 字节"); return; }
        if (sec !== "none" && sec !== "owe" && key && (key.length < 8 || key.length > 63)) { toast("密码需 8–63 位"); return; }
        if (ssid === r.ssid && sec === r.security && !key && enabled === (r.enabled === true)) { toast("没有改动"); return; }
        btn.disabled = true;
        stat.textContent = "正在读取当前配置…";
        call("wireless").then(function (wd) {
          var rows2 = Array.isArray(wd) ? wd : ((wd && (wd.profiles || wd.radios)) || []);
          var cur = null;
          for (var j = 0; j < rows2.length; j++) if (rows2[j].band === band) cur = rows2[j];
          if (!cur) throw new Error("未找到该频段");
          var payload = { section: cur.section, enabled: enabled, ssid: ssid, security: sec, key: key, revision: cur.revision, peer_revision: "" };
          var tid = hex32();
          stat.textContent = "正在提交并应用…";
          return call("config_submit", { id: tid, kind: "wifi", payload: JSON.stringify(payload), revision: cur.config_revision })
            .then(function (st) { return waitConfig(tid, st, stat); });
        })
          .then(function (res) {
            stat.textContent = res.state === "unverified" ? "已写入，生效待确认" : "设置成功";
            toast("Wi-Fi 设置已保存");
            setTimeout(function () { closeSheet(); refresh(); loadWifi(); }, 1200);
          })
          .catch(function (e) {
            btn.disabled = false;
            stat.textContent = "";
            var m = e.message || "保存失败";
            if (/conflict/i.test(m)) m = "配置刚被改动，请关闭后重新打开再保存";
            toast(m);
          });
      };
    }).catch(function (e) { toast(e.message || "读取失败"); });
  }

  if ($("#clientList")) {
    $("#clientList").addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest("[data-pause]") : null;
      if (!b) return;
      e.stopPropagation();
      togglePause(b.getAttribute("data-pause"), b.getAttribute("data-name") || "", b);
    });
  }

  if ($("#wifiList")) {
    $("#wifiList").addEventListener("click", function (e) {
      var row = e.target.closest ? e.target.closest("[data-band]") : null;
      if (row) openWifiSheet(row.getAttribute("data-band"));
    });
  }

  /* ---------------- 启动 ---------------- */
  var hadSavedHost = false;
  try {
    // 不保存任何账号密码：清掉历史版本可能留下的凭据键
    ["cpe.pass", "cpe.pwd", "cpe.user", "cpe.username", "cpe.password"].forEach(function (k) {
      try { localStorage.removeItem(k); } catch (e) { }
    });
    var saved = localStorage.getItem("cpe.host");
    if (saved) { $("#host").value = saved; hadSavedHost = true; }
  } catch (e) { }

  // 没有连接记录时才去识别当前网络，免得盖掉上次用过的远程入口
  if (!hadSavedHost) {
    autodetectHost().then(function (a) {
      var box = $("#host");
      if (!box || String(box.value || "").trim()) return;
      if (a) {
        box.value = a;
        try { $("#cmsg").textContent = ""; } catch (e) { }
      } else {
        $("#cmsg").textContent = "未识别到设备，请手动填写地址";
      }
    });
  }
})();
