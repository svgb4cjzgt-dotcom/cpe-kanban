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

  function hostFetch(path, method, body) {
    if (NATIVE) {
      return new Promise(function (resolve) {
        var id = ++seq;
        waits[id] = resolve;
        window.webkit.messageHandlers.cpeHost.postMessage({
          id: id, host: state.host, path: path, method: method || "GET", body: body || ""
        });
      });
    }
    var url = path.indexOf("http") === 0 ? path : ("http://" + state.host + path);
    var opt = { cache: "no-store" };
    if (method === "POST") { opt.method = "POST"; opt.headers = { "Content-Type": "application/json" }; opt.body = body; }
    return fetch(url, opt).then(function (r) { return r.text(); }).catch(function () { return null; });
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
      rpc("network.interface", "dump", {}).catch(function () { return null; })
    ]).then(function (res) {
      if (res[0]) state.data = res[0];
      if (res[1]) state.cell = res[1];
      state.netdump = res[5];
      render(res[0], res[1], res[2], res[3], res[4], res[5]);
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
    setText("#ovTemp", temp === null ? "—" : temp.toFixed(1) + " °C");
    var sys = (radio.system) || {};
    var cpu = num(sys.cpuPct) !== null ? num(sys.cpuPct) : num(radio.cpuPct);
    var ram = num(sys.ramPct) !== null ? num(sys.ramPct) : num(radio.ramPct);
    setText("#ovCpu", cpu === null ? "—" : cpu.toFixed(0) + " %");
    setText("#ovRam", ram === null ? "—" : ram.toFixed(0) + " %");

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
    renderControls(mnet, cellData);
    setText("#stDev", (ov && ov.board && ov.board.model) || "SoftBank Air6");
    setText("#stHost", state.host);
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

  function renderClients(devs) {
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
      html += '<div class="li"><div class="grow">' +
        '<div style="font-size:14.5px">' + esc(name) + '</div>' +
        '<div class="muted" style="font-size:11.5px;margin-top:2px">' + ip + ' · ' + (d.mac || "") + (band ? " · " + band : "") + '</div>' +
        '</div>' +
        (d.online === false ? '<span class="badge" style="font-size:11px">离线</span>' : '') +
        '</div>';
    }
    box.innerHTML = html;
    setText("#cliMeta", devs.length + " 台设备在线");
  }

  function esc(s) { return String(s).replace(/[<>&"]/g, function (c) { return { "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]; }); }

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

  function applyBandLock(auto) {
    var chosen = $$("#bandGrid .band.on").map(function (e) { return Number(e.dataset.band); });
    if (!auto && !chosen.length) { toast("请先选择要锁定的频段"); return; }
    var op = auto
      ? { rat: "NR", mode: "auto", entries: [], target: "band" }
      : { rat: "NR", mode: "band", entries: chosen.map(function (b) { return { band: b }; }), target: "band" };
    toast("正在下发锁定配置…");
    runPanel("lock_prepare", { modem: "air6", operation: op }, 90000)
      .then(function (prep) {
        return runPanel("lock_execute", {
          modem: "air6", operation: op,
          revision: prep.revision, confirmation: prep.confirmation
        }, 320000);
      })
      .then(function (r) {
        if (!r || r.savedVerified !== true) throw new Error("模组未确认本次锁定");
        toast(auto ? "已恢复自动选网" : "频段锁定成功");
        setTimeout(function () { readLock(); refresh(); }, 1200);
      })
      .catch(function (e) { toast(e.message || "锁定失败"); });
  }

  function applyCellLock() {
    var pci = Number($("#cellPci").value), arfcn = Number($("#cellArfcn").value);
    if (!pci || !arfcn) { toast("请填写 PCI 与 ARFCN"); return; }
    var op = { rat: "NR", mode: 1, entries: [{ pci: pci, arfcn: arfcn }] };
    toast("正在下发小区锁定…");
    runPanel("lock_prepare", { modem: "air6", operation: op }, 90000)
      .then(function (prep) {
        return runPanel("lock_execute", {
          modem: "air6", operation: op,
          revision: prep.revision, confirmation: prep.confirmation
        }, 320000);
      })
      .then(function (r) {
        if (!r || r.savedVerified !== true) throw new Error("模组未确认本次锁定");
        toast("小区锁定成功");
        setTimeout(function () { readLock(); refresh(); }, 1200);
      })
      .catch(function (e) { toast(e.message || "锁定失败，参数可能不被模组接受"); });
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
            return panelControl("lock_prepare", { modem: "air6", operation: op })
              .then(function (prep) {
                return panelControl("lock_execute", {
                  modem: "air6", operation: op,
                  revision: prep.revision, confirmation: prep.confirmation
                });
              });
          });
        }, Promise.resolve());
      })
      .then(function () { toast("已清除锁定"); setTimeout(function () { readLock(); refresh(); }, 1200); })
      .catch(function (e) { toast(e.message || "解锁失败"); });
  }

  /* ---------------- 交互绑定 ---------------- */
  $("#btnConnect").addEventListener("click", function () {
    var host = ($("#host").value || "").trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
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
        $("#cmsg").textContent = "连接成功";
        setTimeout(enter, 220);
      })
      .catch(function (e) {
        $("#cmsg").textContent = e.message || "连接失败，请确认手机已连上这台路由器的 Wi-Fi";
        btn.disabled = false; btn.textContent = "信任并连接";
      });
  });

  function enter() {
    $("#connect").hidden = true;
    $("#app").hidden = false;
    refresh();
    readLock();
    startTimer();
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
      if (go === "devices") loadWifi();
      if (go === "control" && !state.lock) readLock();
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
    call("mobile_network_save", { action: "save", flight: on ? "1" : "0" })
      .then(function () { toast(on ? "已开启飞行模式" : "已关闭飞行模式"); })
      .catch(function (e) { toast(e.message || "切换失败"); refresh(); });
  });

  $("#selRat").addEventListener("change", function () {
    var v = this.value;
    call("mobile_network_save", { action: "save", rat: v })
      .then(function () { toast("网络模式已更新"); setTimeout(refresh, 1500); })
      .catch(function (e) { toast(e.message || "切换失败"); });
  });

  $("#btnAt").addEventListener("click", function () {
    var cmd = ($("#atCmd").value || "").trim();
    if (!cmd) return;
    $("#atOut").value = "发送中…";
    call("modem_at", { command: cmd, section: "air6" })
      .then(function (d) {
        var out = (d && (d.output || d.lines)) || [];
        $("#atOut").value = Array.isArray(out) ? out.join("\n") : String(out || "无输出");
      })
      .catch(function (e) { $("#atOut").value = "失败：" + (e.message || "AT 通道不可用"); });
  });

  $("#btnReboot").addEventListener("click", function () {
    if (!confirm("确定重启路由器？网络会中断约 1 分钟。")) return;
    call("system_reboot").then(function () { toast("重启指令已下发"); }).catch(function (e) { toast(e.message); });
  });

  $("#rowApn").addEventListener("click", openApnSheet);
  $("#rowDevice").addEventListener("click", openDeviceSheet);
  $("#rowQuota").addEventListener("click", openQuotaSheet);
  $("#rowSms").addEventListener("click", openSmsSheet);
  $("#rowLog").addEventListener("click", openLogSheet);
  $("#rowDiag").addEventListener("click", openDiagSheet);
  $("#rowOta").addEventListener("click", openOtaSheet);
  $("#rowLogout").addEventListener("click", function () {
    if (!confirm("断开后需要重新输入密码连接。")) return;
    state.sid = ""; $("#app").hidden = true; $("#connect").hidden = false;
    $("#btnConnect").disabled = false; $("#btnConnect").textContent = "信任并连接";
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
        call("mobile_network_save", { action: "save", apn: v })
          .then(function () { closeSheet(); toast("APN 已保存"); setTimeout(refresh, 1500); })
          .catch(function (e) { toast(e.message || "保存失败"); });
      };
    }).catch(function (e) { toast(e.message); });
  }

  function openDeviceSheet() {
    Promise.all([
      call("device_identity").catch(function () { return null; }),
      call("overview").catch(function () { return null; }),
      call("ota_status").catch(function () { return null; })
    ]).then(function (r) {
      var id = r[0] || {}, ov = r[1] || {}, ota = r[2] || {};
      var b = ov.board || {};
      var rel = b.release || {};
      var rows = [
        ["设备型号", b.model || "SoftBank Air6"],
        ["主机名", b.hostname || "—"],
        ["系统版本", rel.description || ota.currentLabel || "—"],
        ["内核", b.kernel || "—"],
        ["IMEI", id.imei || "—"],
        ["序列号", id.serial || "—"],
        ["LAN MAC", id.lan_mac || "—"],
        ["WAN MAC", id.wan_mac || "—"],
        ["运行时长", fmtUptime(num(ov.uptime))]
      ];
      openSheet('<h3>设备信息</h3><div class="card tight">' + rows.map(function (x) {
        return '<div class="li"><div class="grow">' + x[0] + '</div><div class="r num">' + esc(x[1]) + '</div></div>';
      }).join("") + '</div><div class="btns"><button class="btn gray" id="dsClose">关闭</button></div>').querySelector("#dsClose").onclick = closeSheet;
    }).catch(function (e) { toast(e.message); });
  }

  function openQuotaSheet() {
    call("cellular", { modem: "air6" }).then(function (c) {
      var q = (c.radio && c.radio.quota) || c.quota || {};
      var u = q.usage || {};
      var rows = [
        ["今日下行", fmtBytes(num(u.todayDownBytes))],
        ["今日上行", fmtBytes(num(u.todayUpBytes))],
        ["本月下行", fmtBytes(num(u.monthDownBytes))],
        ["本月上行", fmtBytes(num(u.monthUpBytes))]
      ];
      var limit = q.limit || {};
      var html = '<h3>流量统计</h3><div class="card tight">' + rows.map(function (x) {
        return '<div class="li"><div class="grow">' + x[0] + '</div><div class="r num">' + x[1] + '</div></div>';
      }).join("") + '</div>';
      if (limit.monthlyMB || limit.monthlyBytes) {
        html += '<div class="muted" style="margin:10px 4px">套餐限额 ' + (limit.monthlyMB || fmtBytes(limit.monthlyBytes)) + '</div>';
      }
      html += '<div class="btns"><button class="btn gray" id="qsClose">关闭</button></div>';
      openSheet(html).querySelector("#qsClose").onclick = closeSheet;
    }).catch(function (e) { toast(e.message); });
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
      s.querySelector("#smsBox").innerHTML = '<div class="muted" style="text-align:center;padding:16px">' + esc(e.message || "短信不可用") + '</div>';
    });
  }

  function openLogSheet() {
    var s = openSheet('<h3>系统日志</h3><textarea id="logBox" readonly style="min-height:280px">读取中…</textarea>' +
      '<div class="btns"><button class="btn gray" id="lgClose">关闭</button></div>');
    s.querySelector("#lgClose").onclick = closeSheet;
    call("system_log").then(function (d) {
      var txt = typeof d === "string" ? d : (d && (d.log || d.text || d.lines)) || "";
      if (Array.isArray(txt)) txt = txt.join("\n");
      s.querySelector("#logBox").value = txt || "暂无日志";
    }).catch(function (e) { s.querySelector("#logBox").value = "读取失败：" + (e.message || ""); });
  }

  function openDiagSheet() {
    var s = openSheet('<h3>网络诊断</h3><div class="muted" style="margin-bottom:10px">在设备上执行一次连通性检查。</div>' +
      '<div id="diagOut" class="muted"></div>' +
      '<div class="btns"><button class="btn" id="diagRun">开始诊断</button><button class="btn gray" id="dgClose">关闭</button></div>');
    s.querySelector("#dgClose").onclick = closeSheet;
    s.querySelector("#diagRun").onclick = function () {
      s.querySelector("#diagOut").textContent = "正在执行…";
      call("diagnostics").then(function (cap) {
        return call("diagnostic_run", { id: "ping" });
      }).then(function (r) {
        s.querySelector("#diagOut").textContent = typeof r === "string" ? r : JSON.stringify(r, null, 2).slice(0, 1500);
      }).catch(function (e) { s.querySelector("#diagOut").textContent = "失败：" + (e.message || ""); });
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
  function loadWifi() {
    var box = $("#wifiList"); if (!box) return;
    call("wifi_radios").then(function (d) {
      var radios = d.radios || d.bands || d || [];
      if (!Array.isArray(radios)) radios = [];
      if (!radios.length) { box.innerHTML = '<div class="li"><div class="grow muted">暂无无线信息</div></div>'; return; }
      box.innerHTML = radios.map(function (r) {
        var bandName = { "2g": "2.4 GHz", "5g": "5 GHz", "6g": "6 GHz" }[r.band] || r.band || "无线";
        var ifs = r.interfaces || [];
        var it = ifs[0] || {};
        var cfg = it.config || {};
        var ssid = it.ssid || cfg.ssid || r.ssid || "—";
        var up = !(it.disabled === true || cfg.disabled === true || r.disabled === true);
        var extra = [];
        if (r.channel) extra.push("信道 " + r.channel);
        if (it.mode || r.mode) extra.push(it.mode || r.mode);
        return '<div class="li"><div class="grow"><div style="font-size:14.5px">' + esc(bandName) + '</div>' +
          '<div class="muted" style="font-size:11.5px;margin-top:2px">' + esc(ssid) +
          (extra.length ? ' · ' + esc(extra.join(" · ")) : '') + '</div></div>' +
          '<span class="badge' + (up ? ' g' : '') + '">' + (up ? "已开启" : "已关闭") + '</span></div>';
      }).join("");
    }).catch(function (e) {
      box.innerHTML = '<div class="li"><div class="grow muted">' + esc(e.message || "读取失败") + '</div></div>';
    });
  }

  /* ---------------- 启动 ---------------- */
  try {
    var saved = localStorage.getItem("cpe.host");
    if (saved) $("#host").value = saved;
  } catch (e) { }
})();
