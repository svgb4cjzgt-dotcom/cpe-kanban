/* Cell-Z · 信号看板
 * 射频数据取自本机路由器的 ubus 接口；SIM 运营商/制式/IP 取自 iOS 本机。
 * 不保存任何账号密码。
 */
(function () {
  "use strict";

  var $ = function (s) { return document.querySelector(s); };
  var GUEST = "00000000000000000000000000000000";

  var NATIVE = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.cpeHost);
  var HASSYS = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.cpeSystem);

  var state = {
    host: "192.168.17.1", pass: "", sid: "",
    timer: null, interval: 5000, busy: false, reqId: 0, sys: null
  };

  var waits = {}, seq = 0;
  var sysWaits = {}, sysSeq = 0;

  window.__cpeHostDone = function (id, ok, text) {
    var f = waits[id]; if (!f) return; delete waits[id]; f(ok ? text : null);
  };
  window.__cpeSystemDone = function (id, json) {
    var f = sysWaits[id]; if (!f) return; delete sysWaits[id];
    var v = null;
    try { v = JSON.parse(json); } catch (e) { v = null; }
    f(v);
  };

  /* ---------------- 传输 ---------------- */
  function rawFetch(addr, path, method, body) {
    if (NATIVE) {
      return new Promise(function (resolve) {
        var id = ++seq;
        waits[id] = resolve;
        window.webkit.messageHandlers.cpeHost.postMessage({
          id: id, host: addr, path: path, method: method || "GET", body: body || ""
        });
        setTimeout(function () { if (waits[id]) { delete waits[id]; resolve(null); } }, 14000);
      });
    }
    var base = /^https?:\/\//i.test(addr) ? "" : "http://";
    var url = /^http/i.test(path) ? path : (base + addr + path);
    var opt = { cache: "no-store" };
    if (method === "POST") { opt.method = "POST"; opt.headers = { "Content-Type": "application/json" }; opt.body = body; }
    return fetch(url, opt).then(function (r) { return r.text(); }).catch(function () { return null; });
  }

  function hostFetch(path, method, body) { return rawFetch(state.host, path, method, body); }

  function rpc(object, method, args, owner) {
    var body = JSON.stringify({
      jsonrpc: "2.0", id: ++state.reqId, method: "call",
      params: [owner || state.sid || GUEST, object, method, args || {}]
    });
    return hostFetch("/ubus", "POST", body).then(function (text) {
      if (!text) throw new Error("设备无响应，确认手机已连上这台路由器");
      var r;
      try { r = JSON.parse(text); } catch (e) { throw new Error("设备返回格式异常"); }
      if (r.error) {
        if (r.error.code === -32001) { state.sid = ""; throw new Error("登录已过期，请重新连接"); }
        if (r.error.code === -32002) throw new Error("当前账号无此权限");
        throw new Error(r.error.message || "接口调用失败");
      }
      var status = r.result ? r.result[0] : -1;
      var value = r.result ? r.result[1] : null;
      if (status !== 0) {
        if (object === "session" && method === "login") throw new Error("管理密码不正确");
        throw new Error((value && value.error && value.error.message) || "接口暂不可用");
      }
      return value;
    });
  }

  function call(method, args) {
    return rpc("sios", method, args).then(function (v) {
      if (v && v.ok === false) throw new Error((v.error && v.error.message) || "操作未完成");
      return (v && Object.prototype.hasOwnProperty.call(v, "data")) ? v.data : v;
    });
  }

  function sysInfo() {
    if (!HASSYS) return Promise.resolve(null);
    return new Promise(function (resolve) {
      var id = ++sysSeq;
      sysWaits[id] = resolve;
      try { window.webkit.messageHandlers.cpeSystem.postMessage({ id: id }); }
      catch (e) { delete sysWaits[id]; resolve(null); }
      setTimeout(function () { if (sysWaits[id]) { delete sysWaits[id]; resolve(null); } }, 3000);
    });
  }

  /* ---------------- 工具 ---------------- */
  function num(v) { if (v === null || v === undefined || v === "") return null; var n = Number(v); return isNaN(n) ? null : n; }
  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function pct(v, a, b) { return clamp((v - a) / (b - a) * 100, 0, 100); }
  function esc(s) { return String(s === undefined || s === null ? "" : s).replace(/[<>&"]/g, function (c) { return { "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]; }); }
  function setText(sel, v) {
    var e = $(sel); if (!e) return;
    e.textContent = (v === undefined || v === null || v === "" || v === "—") ? "—" : v;
  }
  function fmtBytes(b) {
    if (b === null || b === undefined || isNaN(b)) return "—";
    if (b < 1024) return b + " B";
    if (b < 1048576) return (b / 1024).toFixed(1) + " KB";
    if (b < 1073741824) return (b / 1048576).toFixed(1) + " MB";
    return (b / 1073741824).toFixed(2) + " GB";
  }
  function fmtUptime(s) {
    if (s === null || s === undefined || isNaN(s)) return "—";
    s = Math.floor(s);
    var d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (d > 0) return d + " 天 " + h + " 小时";
    if (h > 0) return h + " 小时 " + m + " 分";
    return m + " 分";
  }
  function ratLabel(code) {
    var map = { "15": "5G SA", "14": "5G NSA", "13": "5G", "12": "5G", "11": "4G", "10": "4G", "9": "4G" };
    return map[String(code)] || (code ? ("制式 " + code) : "—");
  }
  function toast(msg) {
    var t = $("#toast");
    t.textContent = msg; t.classList.add("on");
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.classList.remove("on"); }, 2200);
  }

  function serving(cell) {
    var radio = (cell && cell.radio) || {};
    var list = radio.serving || [];
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].role !== "neighbor") return list[i];
    return list[0] || {};
  }

  /* ---------------- 刷新与渲染 ---------------- */
  function refresh() {
    if (state.busy || !state.sid) return Promise.resolve();
    state.busy = true;
    $("#btnRefresh").classList.add("on");
    return Promise.all([
      call("overview", { clients_only: "0" }).catch(function () { return null; }),
      call("cellular", { modem: "air6" }).catch(function () { return null; }),
      call("mobile_network_status").catch(function () { return null; }),
      call("aggregation").catch(function () { return null; }),
      call("device_identity").catch(function () { return null; }),
      rpc("network.interface", "dump", {}).catch(function () { return null; })
    ]).then(function (r) {
      render(r[0], r[1], r[2], r[3], r[4], r[5]);
    }).catch(function (e) {
      toast(e.message || "刷新失败");
    }).then(function () {
      state.busy = false;
      $("#btnRefresh").classList.remove("on");
    });
  }

  function render(ov, cell, mnet, agg, ident, dump) {
    var radio = (cell && cell.radio) || (ov && ov.radio) || {};
    var s = serving(cell) || {};
    var band = s.band || "";
    var rsrp = num(s.rsrp), rsrq = num(s.rsrq), sinr = num(s.sinr), rssi = num(s.rssi);

    setText("#hRsrp", rsrp === null ? "—" : rsrp);
    setText("#mRssi", rssi === null ? "—" : rssi);
    setText("#mRsrp", rsrp === null ? "—" : rsrp);
    setText("#mRsrq", rsrq === null ? "—" : rsrq);
    setText("#mSinr", sinr === null ? "—" : sinr);

    var barH = rsrp === null ? 3 : clamp(pct(rsrp, -140, -80), 3, 100);
    var bar = $("#hBar"); if (bar) bar.style.height = barH + "%";

    var gen = /^n/i.test(band) ? "5G" : (/^[bB]/.test(band) ? "4G" : "");
    var op = radio.operator || s.operator || "";
    var label = (band || "无服务") + (gen ? " · " + gen : "") + (s.pci !== undefined ? " · PCI " + s.pci : "");
    var hc = $("#hCell");
    if (hc) hc.innerHTML = band ? esc(label) : "未读取到服务小区";

    setText("#sRat", s.rat || (gen || "—"));
    setText("#sOp", op || "—");
    setText("#sTac", s.tac === undefined ? "—" : s.tac);
    setText("#sPci", s.pci === undefined ? "—" : s.pci);
    setText("#sArfcn", s.channel === undefined ? "—" : s.channel);
    setText("#sBand", band || "—");
    setText("#sBw", s.dlBandwidthMHz ? s.dlBandwidthMHz + " MHz" : "—");
    setText("#sUlBw", s.ulBandwidthMHz ? s.ulBandwidthMHz + " MHz" : "—");
    setText("#sScs", s.scsKHz ? s.scsKHz + " kHz" : "—");
    setText("#sCell", s.cellId || "—");
    setText("#sTech", (mnet && mnet.rat !== undefined) ? ratLabel(mnet.rat) : "—");
    var temp = num(radio.temperature);
    setText("#sTemp", temp === null ? "—" : temp.toFixed(1) + " °C");

    // 载波
    var cars = (cell && cell.radio && cell.radio.carriers) || radio.carriers || [];
    var box = $("#carList");
    if (box) {
      if (!cars.length) box.innerHTML = '<div class="row"><span>载波</span><b class="mute">无数据</b></div>';
      else box.innerHTML = cars.map(function (c, i) {
        var pcc = String(c.role || "").toLowerCase() === "pcc" || i === 0;
        return '<div class="car"><span class="tag' + (pcc ? "" : " scc") + '">' + (pcc ? "PCC" : "SCC") + "</span>" +
          '<div class="grow"><div class="t">' + esc(c.band || "—") +
          (c.dlBandwidthMHz ? " · " + c.dlBandwidthMHz + " MHz" : "") + (c.active === false ? "（未激活）" : "") + "</div>" +
          '<div class="m">ARFCN ' + esc(c.channel === undefined ? "—" : c.channel) +
          " · PCI " + esc(c.pci === undefined ? "—" : c.pci) + (c.scsKHz ? " · " + c.scsKHz + " kHz" : "") + "</div></div></div>";
      }).join("");
    }

    var aggOk = agg && agg.supported ? (agg.enabled ? "已启用" : "未启用") : "—";
    var lines = (agg && agg.lines) || [];
    var up = 0;
    for (var i2 = 0; i2 < lines.length; i2++) if (lines[i2] && lines[i2].up) up++;
    setText("#sAgg", lines.length ? (aggOk + " · " + up + "/" + lines.length + " 路在线") : aggOk);

    // 邻区
    var nb = radio.neighbors || [];
    var nbBox = $("#nbList");
    if (nbBox) {
      if (!nb.length) nbBox.innerHTML = '<div class="row" style="justify-content:center"><span class="mute">暂无邻区数据</span></div>';
      else {
        var arr = nb.slice(0).sort(function (a, b) { return (num(b.rsrp) || -999) - (num(a.rsrp) || -999); });
        nbBox.innerHTML = arr.slice(0, 12).map(function (x) {
          var v = num(x.rsrp);
          return '<div class="nb"><div class="b">' + esc(x.band || "—") + "</div>" +
            '<div class="p">' + esc(x.pci === undefined ? "—" : x.pci) + "</div>" +
            '<div class="s"><i style="width:' + (v === null ? 4 : clamp(pct(v, -140, -80), 3, 100)) + '%"></i></div>' +
            '<div class="d">' + (v === null ? "—" : v + " dBm") + "</div></div>";
        }).join("");
      }
    }

    // 网络
    var sys = (ov && ov.system) || {};
    var tr = sys.traffic || {};
    var rates = sys.rates || {};
    var live = (radio.diagnostic && radio.diagnostic.live) || {};
    var kbps = live.kbps || {};
    var dl = num(kbps.down); dl = dl === null ? null : dl / 1000;
    var ul = num(kbps.up); ul = ul === null ? null : ul / 1000;
    var dlB = num(rates.downloadBytesPerSecond), ulB = num(rates.uploadBytesPerSecond);
    if (dlB !== null) dl = dlB * 8 / 1e6;
    if (ulB !== null) ul = ulB * 8 / 1e6;
    setText("#nDl", dl === null ? "—" : dl.toFixed(dl >= 100 ? 0 : 1) + " Mbps");
    setText("#nUl", ul === null ? "—" : ul.toFixed(ul >= 100 ? 0 : 1) + " Mbps");
    setText("#nWan", wanIpFromDump(dump, ov) || "—");
    setText("#nApn", (mnet && (mnet.currentApn || mnet.apn)) || "—");
    setText("#nToday", fmtBytes(num(tr.todayUpBytes)) + " / " + fmtBytes(num(tr.todayDownBytes)));
    setText("#nMonth", fmtBytes(num(tr.monthUpBytes)) + " / " + fmtBytes(num(tr.monthDownBytes)));
    setText("#nUp", fmtUptime(num(sys.uptime || radio.uptime)));
    var devs = (ov && ov.lan && ov.lan.devices) || [];
    setText("#nDev", devs.length ? devs.length + " 台" : "—");

    // 固件
    var rel = ov && ov.board && ov.board.release;
    var mdl = (ov && ov.board && ov.board.model) || radio.model || "";
    setText("#pFw", (mdl ? mdl + " · " : "") + (rel ? (rel.version || rel.description || "") : ""));
  }

  function wanIpFromDump(dump, ov) {
    var list = (dump && dump.interface) || [];
    for (var i = 0; i < list.length; i++) {
      var it = list[i] || {};
      var n = String(it.interface || "");
      if (!/^(modem|wwan|ppp|apncl)/i.test(n)) continue;
      if (it.up !== true) continue;
      var a = it["ipv4-address"] || [];
      if (a.length && a[0] && a[0].address) return a[0].address + (a[0].mask ? "/" + a[0].mask : "");
    }
    var w = (ov && ov.wan) || {};
    if (w.ipv4) return w.ipv4;
    if (w.addresses && w.addresses.length && w.addresses[0]) return w.addresses[0].address || "";
    if (ov && ov.modem && ov.modem.wanIpv4) return ov.modem.wanIpv4;
    return "";
  }

  /* ---------------- 本机信息 ---------------- */
  function renderPhone(sys) {
    if (!sys) { setText("#pDev", "仅 App 内可读"); return; }
    var sims = sys.sims || [];
    var first = sims[0] || {};
    setText("#pOp", first.name || "系统未提供");
    setText("#pMcc", (first.mcc || first.mnc) ? ((first.mcc || "—") + " / " + (first.mnc || "—")) : "系统未提供");
    setText("#pTech", sys.tech || "—");
    setText("#pCellIp", sys.cellIp || "未激活");
    setText("#pWifiIp", sys.wifiIp || "—");
    setText("#pDev", (sys.machine || sys.device || "—") + (sys.machine ? " (" + (sys.device || "") + ")" : ""));
    setText("#pIos", sys.ios ? "iOS " + sys.ios : "—");
    var b = num(sys.battery);
    setText("#pBat", (b === null || b < 0) ? "—" : Math.round(b * 100) + " %");
  }

  /* ---------------- 登录 ---------------- */
  function enter() {
    $("#login").hidden = true;
    $("#app").hidden = false;
    sysInfo().then(function (s) { state.sys = s; renderPhone(s); });
    refresh();
    startTimer();
  }

  function startTimer() {
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(function () {
      if (document.hidden) return;
      refresh();
      sysInfo().then(function (s) { if (s) { state.sys = s; renderPhone(s); } });
    }, state.interval);
  }

  function connect(host, pass, done) {
    var h = String(host || "").trim().replace(/^https?:\/\//i, "");
    if (!h) { $("#cmsg").textContent = "请填写设备地址"; if (done) done(false); return; }
    var btn = $("#btnConnect");
    if (btn) { btn.disabled = true; btn.textContent = "连接中…"; }
    $("#cmsg").textContent = "正在验证管理密码…";
    state.host = h;
    state.pass = pass || "";
    rpc("session", "login", { username: "root", password: pass || "", timeout: 900 }, GUEST)
      .then(function (v) {
        if (!v || !v.ubus_rpc_session) throw new Error("设备未建立会话");
        state.sid = v.ubus_rpc_session;
        try { localStorage.setItem("cellz.host", h); } catch (e) { }
        $("#cmsg").textContent = "连接成功";
        if (btn) { btn.disabled = false; btn.textContent = "连接"; }
        if (done) done(true);
      })
      .catch(function (e) {
        $("#cmsg").textContent = e.message || "连接失败，确认手机已连上这台路由器的 Wi-Fi";
        if (btn) { btn.disabled = false; btn.textContent = "连接"; }
        if (done) done(false);
      });
  }

  /* ---------------- 交互 ---------------- */
  $("#btnConnect").addEventListener("click", function () {
    var pass = $("#pass").value || "";
    $("#cmsg").textContent = "正在验证管理密码…";
    connect($("#host").value, pass, function (ok) {
      if (ok) {
        try { $("#pass").value = ""; } catch (e) { }
        setTimeout(enter, 160);
      }
    });
  });

  $("#btnRefresh").addEventListener("click", function () { refresh(); sysInfo().then(function (s) { if (s) renderPhone(s); }); });

  function openSheet(html) {
    $("#sheetBody").innerHTML = '<div class="grab" style="margin-top:-8px"></div>' + html;
    $("#mask").classList.add("on");
    $("#sheet").classList.add("on");
    return $("#sheetBody");
  }
  function closeSheet() {
    $("#mask").classList.remove("on");
    $("#sheet").classList.remove("on");
  }
  $("#mask").addEventListener("click", closeSheet);

  $("#btnSet").addEventListener("click", function () {
    var s = openSheet("<h3>连接设置</h3>" +
      '<div class="muted" style="margin-bottom:10px">设备地址可以是局域网 IP，也可以是远程入口地址。密码只在内存中使用，不保存。</div>' +
      '<input id="sHost" type="text" placeholder="设备地址" autocapitalize="off" autocorrect="off" spellcheck="false" value="' + esc(state.host) + '">' +
      '<input id="sPass" type="text" placeholder="管理密码（改地址时填写）" style="-webkit-text-security:disc" autocomplete="off" autocorrect="off" spellcheck="false" value="">' +
      '<div class="btns"><button class="btn gray" id="sClose">关闭</button><button class="btn" id="sSave">保存并重连</button></div>' +
      '<div class="btns"><button class="btn gray" id="sOut">断开连接</button></div>');
    s.querySelector("#sClose").onclick = closeSheet;
    s.querySelector("#sSave").onclick = function () {
      var h = s.querySelector("#sHost").value.trim();
      var p = s.querySelector("#sPass").value;
      if (!h) { toast("请填写地址"); return; }
      if (!p) { toast("改地址需要重新输入管理密码"); return; }
      closeSheet();
      state.sid = "";
      connect(h, p, function (ok) {
        if (ok) { toast("已重新连接"); refresh(); }
        else toast("连接失败");
        try { s.querySelector("#sPass").value = ""; } catch (e) { }
      });
    };
    s.querySelector("#sOut").onclick = function () {
      closeSheet();
      if (state.timer) clearInterval(state.timer);
      state.sid = "";
      $("#app").hidden = true;
      $("#login").hidden = false;
      $("#cmsg").textContent = "已断开";
      $("#host").value = state.host;
      $("#pass").value = "";
    };
  });

  /* ---------------- 启动 ---------------- */
  try {
    ["cellz.pass", "cellz.pwd", "cellz.password"].forEach(function (k) { try { localStorage.removeItem(k); } catch (e) { } });
    var saved = localStorage.getItem("cellz.host");
    if (saved) { $("#host").value = saved; state.host = saved; }
  } catch (e) { }
  document.addEventListener("visibilitychange", function () { if (!document.hidden && state.sid) refresh(); });
})();
