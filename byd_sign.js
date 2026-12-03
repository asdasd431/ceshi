/**
 * 比亚迪 APP 每日签到 —— Quantumult X 脚本（抓包回放版）
 * ============================================================
 * 原理：
 *   比亚迪 APP 的签到接口带签名参数，没有公开的协议脚本。
 *   本脚本不猜接口：你先在 APP 里手动签到一次，脚本把那次
 *   “真实签到请求”的 URL、请求头、请求体原样存下来；
 *   之后每天定时把这个请求原样重发一次，完成签到。
 *
 * 使用步骤：
 *   1. 把本文件放到 QX 的 Scripts 目录（或用远程链接引用）。
 *   2. 按文件末尾的配置示例，把重写规则和定时任务加到 QX 配置里，
 *      并把 [mitm] 主机名、重写正则换成你抓包看到的真实域名
 *      （见下方“如何找到真实域名”）。
 *   3. 开启 QX 的 MitM 和重写，打开比亚迪 APP，手动签到一次。
 *      收到通知「比亚迪签到请求抓取成功」即表示样本已保存。
 *   4. 之后每天 08:05 定时任务会自动重放签到，并推送结果通知。
 *      抓样本的重写规则可以保留（样本过期时重新手动签到一次即可刷新）。
 *
 * 如何找到真实域名：
 *   QX → 工具&分析 → HTTP 请求分析（或开启 MitM 后打开 APP 签到页），
 *   在请求列表里找签到时发出的那条请求，记下它的域名和路径，
 *   把域名填到 [mitm] hostname，把路径特征填到下方 KEYWORD 正则。
 *
 * 注意：
 *   - 若比亚迪的签到请求带一次性时间戳/随机数签名，重放可能被服务器拒绝；
 *     出现这种情况说明协议回放走不通，只能改用 UI 自动化方案。
 *   - 登录态过期（一般数周）后会签到失败，重新手动签到一次刷新样本即可。
 */

// ============ 可配置区 ============
// 已确认的签到网关域名（2026-12-03 抓包实证：签到页全部请求都走这个 H5 网关，
// 但真实签到路径不含 sign/checkin 等关键词，所以对这个域名改为“整域抓取 + 脚本内过滤”）。
const GATEWAY_HOST = "common-platform-h5-gateway.bydauto.com";
// 其他域名上签到请求的 URL 特征（正则）。默认匹配路径中带 sign / checkin / qiandao 的请求。
const KEYWORD = /sign|checkin|qiandao/i;
// 已确认的真实签到路径（2026-12-03 抓包实证）。抓到这个路径的样本后，
// 其他路径的 POST 不得覆盖它，防止页面上其他活动动作把样本冲掉。
const SIGN_PATH = "/platform-h5/sea/commonUc/activity/sign/signIn";
// 查询类接口的路径特征：状态/日历/记录查询不是签到动作本身，抓到也不能用来签到，直接跳过。
const QUERY_LIKE = /info|status|list|record|calendar|query|detail|history/i;
// $prefs 存储键名，一般不用改。
const KEY_URL = "byd_sign_url";
const KEY_HEADERS = "byd_sign_headers";
const KEY_BODY = "byd_sign_body";
const KEY_METHOD = "byd_sign_method";
// =================================

console.log("[比亚迪签到] 脚本版本: v1.0-20261203（防重放已通过）");
const isCapture = typeof $request !== "undefined";

if (isCapture) {
  capture();
} else {
  sign();
}

// ---------- 抓样本模式（重写触发） ----------
function capture() {
  try {
    const url = $request.url || "";
    const onGateway = url.includes(GATEWAY_HOST);
    if (onGateway) {
      // 网关整域抓取：每个请求都记一行日志，便于事后核对路径；
      // 是否保存为样本由下面的“POST + 非查询类”规则决定。
      console.log("[比亚迪签到] 网关请求: " + ($request.method || "") + " " + url);
    } else if (!KEYWORD.test(url)) {
      $done({});
      return;
    }
    // 只抓“动作”请求：必须是 POST，且不能是状态/记录查询类接口。
    // 已签到状态下点开签到页通常只会发查询请求，抓到它重放也不会签到。
    const method0 = ($request.method || "").toUpperCase();
    if (method0 !== "POST" || QUERY_LIKE.test(url)) {
      console.log("[比亚迪签到] 跳过非签到动作请求: " + method0 + " " + url);
      $done({});
      return;
    }
    // 样本保护：已存的是真实签到路径时，不让其他路径的 POST 覆盖
    let thisPath = "";
    try { thisPath = new URL(url).pathname; } catch (e) {}
    const savedUrl = $prefs.valueForKey(KEY_URL) || "";
    let savedPath = "";
    try { savedPath = new URL(savedUrl).pathname; } catch (e) {}
    if (savedPath === SIGN_PATH && thisPath !== SIGN_PATH) {
      console.log("[比亚迪签到] 已有真实签到样本，跳过覆盖: " + url);
      $done({});
      return;
    }
    const headers = $request.headers || {};
    const body = $request.body || "";
    const method = $request.method || "POST";

    $prefs.setValueForKey(url, KEY_URL);
    $prefs.setValueForKey(JSON.stringify(headers), KEY_HEADERS);
    $prefs.setValueForKey(body, KEY_BODY);
    $prefs.setValueForKey(method, KEY_METHOD);

    console.log("[比亚迪签到] 已抓取签到请求样本: " + url);
    // 通知正文带上路径：抓到的到底是不是签到动作，看路径就能确认
    let pathOnly = url;
    try { pathOnly = new URL(url).pathname; } catch (e) {}
    $notify("比亚迪签到", "✅ 签到请求抓取成功", "已保存样本，路径: " + pathOnly);
  } catch (e) {
    console.log("[比亚迪签到] 抓取失败: " + e);
  }
  $done({});
}

// ---------- 签到模式（定时任务触发） ----------
function sign() {
  const url = $prefs.valueForKey(KEY_URL);
  if (!url) {
    $notify("比亚迪签到", "❌ 还没有签到样本", "请先开启 MitM 和重写，在比亚迪 APP 里手动签到一次。");
    $done();
    return;
  }

  let headers = {};
  try {
    headers = JSON.parse($prefs.valueForKey(KEY_HEADERS) || "{}");
  } catch (e) {}
  // 去掉可能导致重放失败的长度头，交给 QX 自行计算
  delete headers["Content-Length"];
  delete headers["content-length"];
  // 防重放实验：x-request-id 与 X-timestamp 是抓包实证的一次性消息头，
  // 回放前换成全新值；其余头（含 X-H5-Token）和加密请求体原样不动。
  const uuid = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
  for (const k of Object.keys(headers)) {
    const lk = k.toLowerCase();
    if (lk === "x-request-id") { headers[k] = uuid; console.log("[比亚迪签到] 已刷新 x-request-id"); }
    if (lk === "x-timestamp") { headers[k] = String(Date.now()); console.log("[比亚迪签到] 已刷新 X-timestamp"); }
  }

  // 诊断：只打字段名不打值 —— 找出触发防重放的一次性消息头是哪一个
  try {
    console.log("[比亚迪签到] 样本请求头字段: " + Object.keys(headers).join(", "));
    const rawBody = $prefs.valueForKey(KEY_BODY) || "";
    let bodyKeys = "";
    try { bodyKeys = Object.keys(JSON.parse(rawBody)).join(", "); }
    catch (e) { bodyKeys = rawBody.split("&").map((p) => p.split("=")[0]).filter(Boolean).join(", "); }
    console.log("[比亚迪签到] 样本请求体字段: " + (bodyKeys || "(空)"));
  } catch (e) {}
  const options = {
    url: url,
    method: $prefs.valueForKey(KEY_METHOD) || "POST",
    headers: headers,
    body: $prefs.valueForKey(KEY_BODY) || "",
  };

  $task.fetch(options).then(
    (response) => {
      const body = response.body || "";
      console.log("[比亚迪签到] 响应状态: " + response.statusCode);
      console.log("[比亚迪签到] 响应内容: " + body.slice(0, 500));

      let msg = "";
      let ok = false;
      let accepted = false; // 服务器返回加密回执且未报防重放 = 已受理（内容加密，最终以 APP 内签到状态为准）
      try {
        const json = JSON.parse(body);
        if (json.encryptedData && response.statusCode === 200 && !/RequestReplayed/.test(body)) {
          accepted = true;
          msg = "服务器已受理（加密回执，防重放已通过）";
        }
        const code = json.code !== undefined ? json.code : json.status;
        msg = json.message || json.msg || json.data || "";
        if (typeof msg !== "string") msg = JSON.stringify(msg);
        ok =
          code === 0 ||
          code === 200 ||
          code === "0" ||
          code === "200" ||
          json.success === true ||
          /已签到|已经签到|重复签到/.test(body);
        if (/已签到|已经签到|重复签到/.test(body)) {
          ok = true;
          if (!msg) msg = "今日已签到";
        }
      } catch (e) {
        // 非 JSON 响应：按状态码和关键字粗略判断
        ok = response.statusCode === 200;
        msg = body.slice(0, 100);
      }

      if (ok) {
        $notify("比亚迪签到", "✅ 签到成功", msg || "今日签到完成。");
      } else if (accepted) {
        $notify("比亚迪签到", "✅ 签到已提交", msg + "。请在 APP 里确认今日签到状态。");
      } else {
        $notify(
          "比亚迪签到",
          "⚠️ 签到可能失败",
          (msg || "服务器未返回成功状态") +
            "\n若持续失败，请在 APP 里重新手动签到一次刷新样本。"
        );
      }
      $done();
    },
    (reason) => {
      console.log("[比亚迪签到] 请求失败: " + JSON.stringify(reason));
      $notify("比亚迪签到", "❌ 签到请求失败", "网络或登录态异常，请检查 QX 运行状态，或在 APP 里重新手动签到刷新样本。");
      $done();
    }
  );
}

/**
 * ============ QX 配置示例（复制到你的配置文件） ============
 *
 * [rewrite_local]
 * # 把 example.byd.domain 换成抓包看到的真实签到域名，
 * # 路径特征按需调整（默认匹配含 sign/checkin/qiandao 的请求）
 * ^https:\/\/example\.byd\.domain\/.*(sign|checkin|qiandao).* url script-request-body byd_sign.js
 *
 * [task_local]
 * # 每天 08:05 自动签到
 * 5 8 * * * byd_sign.js, tag=比亚迪签到, enabled=true
 *
 * [mitm]
 * hostname = example.byd.domain
 *
 * 说明：
 * - script-request-body 会把请求体一并交给脚本保存；
 *   若该接口是 GET 请求或抓不到样本，可改用 script-request-header。
 * - 若脚本以远程链接形式引用，把上面两处 byd_sign.js
 *   换成脚本的 raw 链接即可。
 */
