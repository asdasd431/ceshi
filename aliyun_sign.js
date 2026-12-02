/**
 * 阿里云社区 每日任务 —— Quantumult X 脚本 v13（按旧版 AliYunRegister.js 逻辑 1:1 移植）
 * ================================================================
 * 移植要点（均来自对旧脚本源码的逐行拆解，2026-12-02）：
 *   - 签到：每组只取“启用窗口内最后一个任务”的动作，POST /task/actionLog，
 *     body 为 form 编码 {actionCode, activityCode(=actionCode), objectId}；
 *   - 互动任务不走 actionLog：直接调真实互动接口由后端自动记账 ——
 *     UCC likeOrNotLike（点赞/收藏/分享/取消）、addComment（文章评论）、
 *     voteAnswer（问答投票）、ebook/mark/add（电子书评价）；
 *     目标 ID 靠正则爬 HTML 列表页（替代旧版远程下载的 Cheerio，不再依赖外链模块）；
 *   - 时间分工（aliyunWeb_time，默认 12 点）：上午做任务，下午领奖 + 真正收分
 *     （receiveAllPendingScore）+ 撤销上午的点赞/收藏，保证次日可重做；
 *   - 三套 CSRF 各取各的：社区 p_csrf（/csrfToken）、UCC uccCsrfToken（现取）、
 *     场景 c_csrf（从 Cookie 截取）。核心 developer/api 调用不带 csrf。
 * 改进（相对旧脚本）：
 *   - 账号按 uccId 去重；Cookie 存储为 JSON 数组，抓包按 cna 替换同账号旧 Cookie，
 *     不再用 @ 切分（真实 Cookie 里可能含 @ 字符，会被切成两半）；
 *   - 无远程模块依赖，不会因下载 Cheerio 失败整轮崩溃。
 * 视频任务已移植：sessionId = md5(cna + 视频id + 时间戳)，算法经逆向+执行对照确认（2026-12-02）。
 *
 * QX 配置（已包含在任务仓库 gallery.json 中，无需手动添加）：
 *   [rewrite_local] getUser → script-request-header 本脚本（抓 Cookie）
 *   [task_local]    0 9,21 * * * 本脚本
 *   [mitm]          hostname = developer.aliyun.com
 * 变量：aliyunWeb_data（Cookie 存储）、aliyunWeb_time（默认 12）、
 *       aliyunWeb_scene / aliyunWeb_video（默认 false）
 */

const BASE = "https://developer.aliyun.com/developer/api";
const UA_PC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
const UA_APP = "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 AliApp(Aliyun/6.7.1) WindVane/8.7.2 1170x2532 WK";
const CK_KEY = "aliyunWeb_data";

// 19 个社区（与旧脚本一致的顺序与名称）
const TASK_GROUPS = [
  ["", "我的社区"], ["ecs", "弹性计算"], ["computenest", "计算巢"], ["yitian", "倚天"],
  ["wuying", "无影"], ["cloudnative", "云原生"], ["viapi", "视觉智能"], ["iot", "物联网"],
  ["aliyun_linux", "龙蜥操作系统"], ["tongyi", "通义大模型"], ["storage", "云存储"],
  ["luoshen", "飞天洛神云网络"], ["database", "数据库"], ["polardb", "PolarDB开源"],
  ["bigdata", "大数据与机器学习"], ["modelscope", "ModelScope模型即服务"],
  ["dns", "域名解析DNS"], ["devops", "云效DevOps"], ["modelstudio", "百炼大模型"],
  ["developer-ecology", "开发者生态"],
];

const isCapture = typeof $request !== "undefined";
if (isCapture) captureCookie(); else main();

// ---------------- 基础工具 ----------------
function getPref(key, def) {
  const v = $prefs.valueForKey(key);
  return v === undefined || v === null || v === "" ? def : v;
}
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const randDelay = () => sleep(1 + Math.floor(Math.random() * 2)); // 旧脚本：每步随机 1–2 秒
const randInt = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
function queryStr(obj) {
  return Object.keys(obj).filter((k) => obj[k] !== undefined && obj[k] !== null)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(obj[k])}`).join("&");
}
function fetchRaw(options) {
  const withTimeout = Promise.race([
    $task.fetch(options),
    new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 10000)),
  ]);
  return withTimeout.then((r) => r, () => null);
}
// 旧脚本 Request 语义：POST 的 params 拼 URL 查询串；body 默认 form 编码，dataType='json' 时 JSON
async function api(cookie, method, path, { params, body, dataType, headers } = {}) {
  let url = path.startsWith("http") ? path : BASE + path;
  if (method === "POST" && params) url += (url.includes("?") ? "&" : "?") + queryStr(params);
  if (method === "GET" && params) url += (url.includes("?") ? "&" : "?") + queryStr(params);
  const options = {
    url, method,
    headers: Object.assign({
      Cookie: cookie, "User-Agent": UA_PC, Referer: "https://developer.aliyun.com/",
    }, headers || {}),
  };
  if (body !== undefined) {
    if (dataType === "json") {
      options.headers["Content-Type"] = "application/json;charset=UTF-8";
      options.body = JSON.stringify(body);
    } else {
      options.headers["Content-Type"] = "application/x-www-form-urlencoded;charset=UTF-8";
      options.body = queryStr(body);
    }
  }
  const resp = await fetchRaw(options);
  if (!resp) return null;
  try { return JSON.parse(resp.body || "{}"); } catch (e) { return resp.body; }
}
async function fetchText(cookie, url) {
  const resp = await fetchRaw({
    url, method: "GET",
    headers: { Cookie: cookie, "User-Agent": UA_PC, Referer: "https://developer.aliyun.com/" },
  });
  return resp ? String(resp.body || "") : "";
}
const getCallback = () => "jsonp_" + Date.now() + "_" + Math.ceil(100000 * Math.random());
function parseJSONP(text) {
  if (!text) return null;
  const s = String(text);
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { return null; }
}

// ---------------- Cookie 抓取与账号解析 ----------------
function loadAccounts() {
  const raw = getPref(CK_KEY, "");
  if (!raw) return [];
  const t = String(raw).trim();
  if (t.startsWith("[")) {
    try {
      return JSON.parse(t).filter((e) => e && e.token).map((e) => ({ token: e.token, name: e.userName || "" }));
    } catch (e) { /* 落到下面按整串处理 */ }
  }
  // 历史格式：整串就是一个 Cookie（里面可能含 @，绝不能按 @ 切分）
  return [{ token: t, name: "" }];
}
function saveAccounts(list) {
  $prefs.setValueForKey(JSON.stringify(list.map((a) => ({ token: a.token, userName: a.name || "" }))), CK_KEY);
}
function captureCookie() {
  try {
    const headers = $request.headers || {};
    const cookie = headers["Cookie"] || headers["cookie"] || "";
    if (cookie && /cna=|c_csrf=|login_aliyunid/.test(cookie)) {
      const cnaOf = (c) => (String(c).match(/cna=([^;]+)/) || [])[1] || null;
      const list = loadAccounts();
      const cna = cnaOf(cookie);
      // 旧格式残留（整串里带 @ 的损坏存储）或同设备 cna 命中 → 直接整条替换
      let idx = cna ? list.findIndex((a) => cnaOf(a.token) === cna) : -1;
      if (idx < 0) idx = list.findIndex((a) => a.token.includes("@"));
      if (idx >= 0) {
        const changed = list[idx].token !== cookie;
        list[idx].token = cookie;
        saveAccounts(list);
        // 无论是否变化都通知，让用户能确认抓取规则确实在触发
        $notify("阿里云社区", changed ? "✅ Cookie 已更新" : "✅ Cookie 已抓到（与已存相同）",
          changed ? "旧 Cookie 已替换，可运行每日任务脚本。" : "存储中的就是这份 Cookie。");
      } else {
        list.push({ token: cookie, name: "" });
        saveAccounts(list);
        $notify("阿里云社区", "✅ Cookie 抓取成功", "已保存，可运行每日任务脚本。");
      }
    } else {
      console.log("[阿里云社区] 抓取触发但请求里没有有效 Cookie 字段");
    }
  } catch (e) {
    console.log("[阿里云社区] 抓 Cookie 失败: " + e);
  }
  $done({});
}

// ---------------- CSRF（三套，互不通用） ----------------
// 取 csrf token；同时带回该响应 Set-Cookie 的会话 Cookie——
// token 与取 token 时的会话绑定，后续 POST 必须带上这份会话 Cookie，否则报 session not found
function mergeCookies(base, setCookieRaw) {
  if (!setCookieRaw) return base;
  const jar = {};
  String(base).split(";").forEach((p) => { const i = p.indexOf("="); if (i > 0) jar[p.slice(0, i).trim()] = p.slice(i + 1).trim(); });
  const rawList = Array.isArray(setCookieRaw) ? setCookieRaw : String(setCookieRaw).split(/,(?=[^;,]+?=)/);
  for (const sc of rawList) {
    const first = String(sc).split(";")[0];
    const i = first.indexOf("=");
    if (i > 0) jar[first.slice(0, i).trim()] = first.slice(i + 1).trim();
  }
  return Object.keys(jar).map((k) => `${k}=${jar[k]}`).join("; ");
}
async function getCsrfToken(cookie, objectId, type) {
  const resp = await fetchRaw({
    url: "https://developer.aliyun.com/csrfToken", method: "GET",
    headers: { Cookie: cookie, "User-Agent": UA_APP, Referer: `https://developer.aliyun.com/${type}/${objectId}` },
  });
  if (!resp) return { token: "", cookie };
  let token = "";
  try { token = JSON.parse(resp.body || "{}").token || ""; } catch (e) {}
  const sc = resp.headers && (resp.headers["Set-Cookie"] || resp.headers["set-cookie"]);
  return { token, cookie: mergeCookies(cookie, sc) };
}
async function getUccCsrfToken(cookie) {
  const url = "https://ucc.aliyun.com/uccPagingComponent/getUser?" +
    queryStr({ uccCsrfToken: "", callback: getCallback() });
  const resp = await fetchRaw({ url, method: "GET", headers: { Cookie: cookie, "User-Agent": UA_PC } });
  const obj = resp ? parseJSONP(resp.body) : null;
  return (obj && obj.data && obj.data.uccCsrfToken) || "";
}

// ---------------- 签到 / 领奖 ----------------
async function getTaskGroupId(cookie, code) {
  const res = await api(cookie, "GET", "/sign/getUserSpaceSignInDetail", { params: { excode: code } });
  return (res && res.data && res.data.taskGroupId) || null;
}
async function getSignDetail(cookie, code) {
  const res = await api(cookie, "GET", "/sign/getUserSpaceSignInDetail", { params: { excode: code } });
  return (res && res.data) || null;
}
function todaySignStatus(detail) {
  if (!detail || !Array.isArray(detail.signInList)) return null;
  const t = detail.signInList.find((x) => x.today);
  return t ? t.status : null;
}
// 旧脚本 getTasks：只取启用窗口内“最后一个”任务的动作；窗口字段优先 gmtEnable*，兼容 gmt*
async function getSignAction(cookie, taskGroupId) {
  const res = await api(cookie, "GET", "/task/getTaskGroup", { params: { groupId: taskGroupId } });
  const list = (res && res.data && res.data.taskList) || [];
  const now = Date.now();
  let action = null;
  for (const task of list) {
    const start = task.gmtEnableStart !== undefined ? task.gmtEnableStart : task.gmtStart;
    const end = task.gmtEnableEnd !== undefined ? task.gmtEnableEnd : task.gmtEnd;
    if (start !== undefined && end !== undefined && !(start <= now && now <= end)) continue;
    try {
      const rule = JSON.parse(String(task.finishRule || "{}").replace(/&quot;/g, '"'));
      const a0 = rule.actions && rule.actions[0];
      if (a0 && a0.actionCode) {
        const objectId = a0.objectId || (rule.conditions && rule.conditions[0] && rule.conditions[0].objectId);
        action = { actionCode: a0.actionCode, activityCode: a0.actionCode, objectId };
      }
    } catch (e) {}
  }
  return action;
}
async function signin(cookie, action, groupName, log) {
  if (!action) { log(`✅ 签到 - ${groupName}: 该社区无签到任务`); return; }
  const res = await api(cookie, "POST", "/task/actionLog", { body: action }); // form 编码
  log(`✅ 签到 - ${groupName}: ${(res && (res.message || res.msg)) || "已提交"}`);
}
async function assessAndReceive(cookie, taskGroupId, groupName, log) {
  if (!taskGroupId) return 0;
  const assess = await api(cookie, "GET", "/sign/assessSignInBonusQualification", { params: { taskGroupId } });
  if (!(assess && assess.data)) return 0;
  const bonus = await api(cookie, "POST", "/sign/receiveSignInBonus", { body: { taskGroupId } }); // form
  if (bonus && String(bonus.code) === "200") {
    const pts = Number(bonus.data) || 0;
    log(`🎁 ${groupName} 签到抽奖: 获得 ${pts} 积分`);
    return pts;
  }
  log(`🎁 ${groupName} 签到抽奖: ${(bonus && bonus.message) || "失败"}`);
  return 0;
}

// ---------------- HTML 列表页提取（替代 Cheerio，正则实现） ----------------
function extractDataIds(html, scopeMarker, itemMarker) {
  let s = String(html || "");
  if (scopeMarker) {
    const i = s.indexOf(scopeMarker);
    if (i >= 0) s = s.slice(i);
  }
  const ids = [];
  const chunks = itemMarker ? s.split(itemMarker) : [s];
  for (const c of chunks) {
    const m = c.match(/data-id="(\d+)"/);
    if (m) ids.push(m[1]);
  }
  return ids;
}
async function getArticleId(cookie) {
  const html = await fetchText(cookie, `https://developer.aliyun.com/group/aliware/article_hot?pageNum=${randInt(1, 31)}`);
  const ids = extractDataIds(html, "community-detail-content", "feed-item");
  return ids.length ? pick(ids) : null;
}
async function getEbookId(cookie) {
  const html = await fetchText(cookie, `https://developer.aliyun.com/ebook/index/__0_0_0_${randInt(1, 501)}`);
  const s = String(html || "");
  const i = s.indexOf("ebook-home-list");
  const scope = i >= 0 ? s.slice(i) : s;
  const ids = [];
  for (const chunk of scope.split("ebook-home-item")) {
    const m = chunk.match(/href="\/ebook\/([^"]+)"/);
    if (m) ids.push(m[1]);
  }
  return ids.length ? pick(ids) : null;
}
async function getAsk(cookie) {
  const html = await fetchText(cookie, `https://developer.aliyun.com/ask?pageNum=${randInt(1, 31)}`);
  const s = String(html || "");
  const withAns = [], unknown = [];
  for (const chunk of s.split("askProduct-item")) {
    const idM = chunk.match(/data-id="(\d+)"/);
    if (!idM) continue;
    const ansM = chunk.match(/askProduct-item-info-answer[\s\S]{0,300}?(\d+)/) || chunk.match(/(\d+)\s*(?:个回答|回答)/);
    const answer = ansM ? parseInt(ansM[1], 10) : -1;
    if (answer > 0) withAns.push({ id: idM[1], answer });
    else if (answer < 0) unknown.push({ id: idM[1], answer });
  }
  const pool = withAns.length ? withAns : unknown; // 回答数解析不到时也试，详情页会验证有没有回答
  return pool.length ? pick(pool) : null;
}
async function getAskAnswerId(cookie, ask) {
  const html = await fetchText(cookie, `https://developer.aliyun.com/ask/${ask.id}`);
  const ids = extractDataIds(html, "answer-list", "answer-item");
  if (!ids.length) return null;
  return pick(ids);
}

// ---------------- 互动任务（不走 actionLog，后端自动记账） ----------------
// UCC 接口返回 JSONP；解析后按 success/code 判断是否真的被服务器确认
let uccDiagLogged = false;
function uccOk(obj) {
  if (!obj) return null; // 无法解析 → 未确认
  if (obj.success === true) return true;
  if (obj.success === false) return false;
  if (obj.code !== undefined) return String(obj.code) === "200" || String(obj.code) === "0";
  return true;
}
async function likeOrNotLike(cookie, objectId, actionCode, status, log) {
  const token = await getUccCsrfToken(cookie);
  const url = "https://ucc.aliyun.com/uccPagingComponent/likeOrNotLike?" + queryStr({
    bizCategory: "yq-article", actionCode, objectId, status,
    uccCsrfToken: token, callback: getCallback(),
  });
  const resp = await fetchRaw({ url, method: "GET", headers: { Cookie: cookie, "User-Agent": UA_PC } });
  if (resp && log && !uccDiagLogged) {
    uccDiagLogged = true;
    log(`🔬 UCC 回执样本: ${String(resp.body || "").slice(0, 150)}`);
  }
  return resp ? uccOk(parseJSONP(resp.body)) : null;
}
async function addComment(cookie, articleId) {
  const token = await getUccCsrfToken(cookie);
  const url = "https://ucc.aliyun.com/uccPagingComponent/addComment?" + queryStr({
    content: "很有用的文章，非常受用，感谢博主", objectId: articleId,
    bizCategory: "yq-comment-type-article", commentType: 0,
    sourceAppCode: "developer-ecology", sourceBizCategory: "developer-ecology-group",
    uccCsrfToken: token, callback: getCallback(),
  });
  const resp = await fetchRaw({ url, method: "GET", headers: { Cookie: cookie, "User-Agent": UA_PC } });
  return resp ? uccOk(parseJSONP(resp.body)) : null;
}
const okMark = (v) => (v === true ? "已确认" : v === false ? "被拒绝" : "已发送未确认");
async function voteAnswer(cookie, askId, answerId, log) {
  const { token, cookie: sessionCookie } = await getCsrfToken(cookie, askId, "ask");
  const res = await api(sessionCookie, "POST", "/my/ask/voteAnswer", {
    params: { p_csrf: token }, body: { id: answerId, votes: 1 },
    headers: { "User-Agent": UA_APP, Referer: `https://developer.aliyun.com/ask/${askId}` },
  });
  if (log) log(res && (String(res.code) === "200" || res.success) ? "🗳 问答投票: 成功" : `🗳 问答投票: ${(res && res.message) || "失败"}`);
  return res;
}
async function addBookComment(cookie, ebookId, log) {
  const { token, cookie: sessionCookie } = await getCsrfToken(cookie, ebookId, "ebook");
  const res = await api(sessionCookie, "POST", "/ebook/mark/add", {
    params: { p_csrf: token }, body: { eBookId: ebookId, score: 10, content: "很棒的一本书" },
    dataType: "json",
    headers: { "User-Agent": UA_APP, Referer: `https://developer.aliyun.com/ebook/${ebookId}` },
  });
  log(res && String(res.code) === "200" ? "📖 电子书评价: 成功" : `📖 电子书评价: ${(res && res.message) || "失败"}`);
}
async function getFavors(cookie) {
  const res = await api(cookie, "GET", "/my/subscribe/listUserFavor", { params: { pageNum: 1, pageSize: 10, type: 1 } });
  return (res && res.data && res.data.list) || [];
}

// ---------------- 场景任务（可选，aliyunWeb_scene=true） ----------------
// 把响应 Set-Cookie 合并进 Cookie 串（同名覆盖），返回合并后的串
function mergeSetCookie(cookieStr, headers) {
  if (!headers) return cookieStr;
  let raw = headers["Set-Cookie"] || headers["set-cookie"] || headers["SET-COOKIE"];
  if (!raw) return cookieStr;
  const items = Array.isArray(raw) ? raw : String(raw).split(/,(?=\s*[A-Za-z0-9_\-]+=)/);
  const map = new Map();
  String(cookieStr).split(";").forEach((p) => {
    const i = p.indexOf("=");
    if (i > 0) map.set(p.slice(0, i).trim(), p.slice(i + 1));
  });
  for (const item of items) {
    const pair = String(item).split(";")[0];
    const i = pair.indexOf("=");
    if (i > 0) map.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}
// 访问 ADC 页面换取新鲜的会话 Cookie 与 c_csrf（存量 c_csrf 的服务器会话过期后，
// 靠重抓 APP 的 Cookie 没用——APP 发的一直是同一个旧值，必须由脚本自己刷新）
async function refreshAdcSession(cookie) {
  const resp = await fetchRaw({
    url: "https://developer.aliyun.com/adc/labs/",
    method: "GET",
    headers: { Cookie: cookie, "User-Agent": UA_PC },
  });
  if (!resp) return { cookie, c_csrf: "" };
  const merged = mergeSetCookie(cookie, resp.headers);
  const m = merged.match(/c_csrf=([^;]*)/);
  return { cookie: merged, c_csrf: m ? m[1] : "" };
}
async function doScene(cookie, log) {
  const csrfM = String(cookie).match(/c_csrf=([^;]*)/);
  const c_csrf = csrfM ? csrfM[1] : "";
  const ADC = "https://developer.aliyun.com/adc/api/";
  const adcGet = (path, params) => api(cookie, "GET", ADC + path, { params, headers: { Referer: "https://developer.aliyun.com/adc/labs/" } });
  // 实测结论（2026-12-02）：带 tags 参数会把目录过滤成 0，不带 tags 时有 110 个场景
  const variants = [
    { difficulty: "", orderBy: "useCountTotal" },
    {},
    { tags: encodeURIComponent(","), difficulty: "", orderBy: "useCountTotal" },
  ];
  let sceneParams = null;
  for (let v = 0; v < variants.length; v++) {
    const probe = await adcGet("getSceneList", Object.assign({}, variants[v], { pageNum: 1, pageSize: 21 }));
    const n = ((probe && probe.data && probe.data.list) || []).length;
    if (n > 0) { sceneParams = variants[v]; break; }
  }
  if (!sceneParams) { log("🧪 场景任务: 各种参数下目录都为空（场景可能已下线），跳过"); return; }
  for (let attempt = 0; attempt < 8; attempt++) {
    const listRes = await adcGet("getSceneList", Object.assign({}, sceneParams, { pageNum: randInt(1, 10), pageSize: 21 }));
    const list = (listRes && listRes.data && listRes.data.list) || [];
    if (!list.length) continue;
    const sceneId = pick(list).id;
    const detail = await adcGet("getSceneDetailPageInfoById", { id: sceneId });
    const vo = detail && detail.data && detail.data.developerAdcExperienceStatusVO;
    if (!vo || String(vo.buttonCode) !== "1") continue;
    const start = await adcGet("getSceneStartPageInfoById", { id: sceneId });
    if (!start || !start.data) continue;
    const resourceFrom = String(start.data.resourceFrom || "").includes("1") ? "1" : "2";
    if (resourceFrom !== "2") continue;
    // 提交前先刷新 ADC 会话，拿到与服务器会话绑定的新 c_csrf
    const sess = await refreshAdcSession(cookie);
    const useCookie = sess.cookie;
    const useCsrf = sess.c_csrf || c_csrf;
    if (sess.c_csrf && sess.c_csrf !== c_csrf) log("🧪 场景会话: 已刷新 c_csrf");
    const csrfHeaders = { H_csrf: useCsrf, "X-XSRF-TOKEN": useCsrf, "User-Agent": UA_APP };
    const startRes = await api(useCookie, "POST", ADC + "startSceneById", { params: { p_csrf: useCsrf }, body: { id: sceneId, resourceFrom }, headers: csrfHeaders });
    const close = await api(useCookie, "POST", ADC + "closeSceneById", { params: { p_csrf: useCsrf }, body: { sceneId, forceClose: "true" }, headers: csrfHeaders });
    if (close && close.success === true) {
      log("🧪 场景任务: 已完成一个场景（服务器确认）");
    } else {
      const msg = (close && close.message) || "无回执";
      const startMsg = startRes && startRes.message ? `，开始回执: ${startRes.message}` : "";
      log(`🧪 场景任务: 提交未确认 — ${msg}${startMsg}`);
    }
    return;
  }
  log("🧪 场景任务: 多次尝试未找到可做场景，跳过");
}

// ---------------- 视频任务（旧脚本 playVideo 移植，sessionId 算法已逆向确认） ----------------
// sessionId = md5( cna值 + 视频id + Date.now() )，标准 MD5 小写十六进制，无分隔符无盐
function md5hex(input) {
  function rl(n, c) { return (n << c) | (n >>> (32 - c)); }
  function add(x, y) { const l = (x & 0xffff) + (y & 0xffff); const m = (x >> 16) + (y >> 16) + (l >> 16); return (m << 16) | (l & 0xffff); }
  function F(x, y, z) { return (x & y) | (~x & z); }
  function G(x, y, z) { return (x & z) | (y & ~z); }
  function H(x, y, z) { return x ^ y ^ z; }
  function I(x, y, z) { return y ^ (x | ~z); }
  const str = unescape(encodeURIComponent(String(input)));
  const n = str.length;
  const words = [];
  for (let i = 0; i < n; i++) words[i >> 2] = (words[i >> 2] || 0) | (str.charCodeAt(i) << ((i % 4) * 8));
  words[n >> 2] = (words[n >> 2] || 0) | (0x80 << ((n % 4) * 8));
  const totalWords = (((n + 8) >> 6) + 1) * 16;
  for (let i = (n >> 2) + 1; i < totalWords; i++) if (words[i] === undefined) words[i] = 0;
  words[totalWords - 2] = n * 8;
  words[totalWords - 1] = 0;
  let a = 0x67452301, b = 0xefcdab89, c = 0x98badcfe, d = 0x10325476;
  const S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
  const K = [];
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296);
  for (let blk = 0; blk < totalWords; blk += 16) {
    let A = a, B = b, C = c, D = d;
    for (let i = 0; i < 64; i++) {
      let f, g;
      if (i < 16) { f = F(B, C, D); g = i; }
      else if (i < 32) { f = G(B, C, D); g = (5 * i + 1) % 16; }
      else if (i < 48) { f = H(B, C, D); g = (3 * i + 5) % 16; }
      else { f = I(B, C, D); g = (7 * i) % 16; }
      const tmp = D; D = C; C = B;
      B = add(B, rl(add(add(A, f), add(words[blk + g] || 0, K[i])), S[i]));
      A = tmp;
    }
    a = add(a, A); b = add(b, B); c = add(c, C); d = add(d, D);
  }
  const hex = "0123456789abcdef";
  let out = "";
  for (const w of [a, b, c, d]) for (let i = 0; i < 4; i++) { const byte = (w >> (i * 8)) & 0xff; out += hex[(byte >> 4) & 0xf] + hex[byte & 0xf]; }
  return out;
}
function getCookieField(cookie, name) {
  const parts = String(cookie).split(";");
  for (let i = 0; i < parts.length; i++) {
    const kv = parts[i].split("=");
    if (kv[0].trim() == name) return kv[1]; // 与原函数一致：值不 trim、在第二个 = 处截断
  }
  return null;
}
function getSessionId(cookie, videoId) {
  const cna = getCookieField(cookie, "cna") || "";
  return md5hex(cna + videoId + Date.now());
}
function getJsonP(text) {
  return JSON.parse(String(text).replace(/.*\(/, "").replace(/\)/, ""));
}
async function uccLiveGet(cookie, id, path, extra) {
  const ts = Date.now();
  const params = Object.assign({ _: ts, callback: getCallback(ts), version: "1.1.23", id }, extra || {});
  const resp = await fetchRaw({
    url: `https://ucc.aliyun.com/api/ucc/live/open/${path}?` + queryStr(params),
    method: "GET",
    headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36", Cookie: cookie, Referer: `https://developer.aliyun.com/live/${id}` },
  });
  return resp ? String(resp.body || "") : "";
}
async function playVideo(cookie, log, videoId) {
  const id = videoId || "253842"; // 旧脚本写死的视频 id
  const sessionId = getSessionId(cookie, id);
  let detail = null;
  try { detail = getJsonP(await uccLiveGet(cookie, id, "detail")); } catch (e) {}
  const live = (detail && detail.data && detail.data.live) || {};
  const videoTime = Number(live.duration) || 0;
  if (!videoTime) { log(`🎬 视频任务: 视频 ${id} 取不到时长（可能已下线），跳过`); return; }
  log(`🎬 视频任务: 《${live.name || id}》时长 ${videoTime} 秒，开始模拟观看`);
  await uccLiveGet(cookie, id, "view", { sessionId });
  await uccLiveGet(cookie, id, "play", { sessionId });
  // 弹幕心跳：每 3 秒推进 3 秒（与原脚本一致的实时节奏）；安全上限 600 轮（约 30 分钟）
  let rounds = 0;
  for (let seek = 3; seek < videoTime && rounds < 600; seek += 3, rounds++) {
    try { getJsonP(await uccLiveGet(cookie, id, "danmu", { seek })); } catch (e) {}
    await sleep(3);
    if (seek === 60) await uccLiveGet(cookie, id, "online", { sessionId });
    if (seek % 300 === 0) log(`🎬 视频任务: 已观看 ${seek} 秒`);
  }
  log(`🎬 视频任务: 观看完成（推进到 ${Math.min(videoTime, 3 + rounds * 3)} 秒）`);
}

// ---------------- 每账号主流程 ----------------
async function runAccount(acct, idx, seenUcc, summary) {
  const cookie = acct.token;
  const logs = [];
  const log = (s) => { console.log(s); logs.push(s); };

  const user = await api(cookie, "GET", "/my/user/getUser");
  if (!user || !(user.data || user.success)) {
    log(`账号${idx}: ❌ Cookie 无效或已过期，请在 APP 积分商城重新打开一次抓取`);
    log(`账号${idx} 校验返回: ${JSON.stringify(user).slice(0, 150)}`);
    return logs;
  }
  const uccId = user.data && user.data.uccId;
  if (uccId && seenUcc.has(uccId)) {
    log(`账号${idx}: 与前面账号为同一账号 (uccId 相同)，跳过`);
    return logs;
  }
  if (uccId) seenUcc.add(uccId);
  const nick = (user.data && user.data.nickname) || `账号${idx}`;
  log(`账号${idx} (${nick}): ✅ 登录校验通过`);

  const scoreRes = await api(cookie, "GET", "/my/score/getUserScore", { params: { appCode: "developer" } });
  const startScore = scoreRes && scoreRes.data !== undefined ? Number(scoreRes.data) || 0 : null;
  if (startScore !== null) log(`当前总积分: ${startScore}`);
  const pendingStartRes = await api(cookie, "GET", "/score/pending/getUserTotalPendingScore", { params: { appCode: "developer" } });
  const pendingStart = pendingStartRes && pendingStartRes.data !== undefined ? Number(pendingStartRes.data) || 0 : null;

  const controlTime = parseInt(getPref("aliyunWeb_time", "12"), 10) || 12;
  const hour = new Date().getHours();
  let gained = 0;

  if (hour < controlTime) {
    // ===== 上午：做任务 =====
    for (const [code, name] of TASK_GROUPS) {
      const detail = await getSignDetail(cookie, code);
      const gid = detail && detail.taskGroupId;
      if (!gid) continue;
      const action = await getSignAction(cookie, gid);
      await signin(cookie, action, name, log);
      gained += await assessAndReceive(cookie, gid, name, log);
      await randDelay();
    }
    // 电子书评价 ×1
    try {
      const ebookId = await getEbookId(cookie);
      if (ebookId) await addBookComment(cookie, ebookId, log);
    } catch (e) { log("📖 电子书评价: 异常跳过"); }
    await randDelay();
    // 文章/问答互动 ×5 轮（点赞/收藏/评论/分享均校验服务器返回）
    for (let i = 0; i < 5; i++) {
      try {
        const articleId = await getArticleId(cookie);
        if (articleId) {
          const likeOk = await likeOrNotLike(cookie, articleId, "aliyun-public-like", 0, log);
          const favOk = await likeOrNotLike(cookie, articleId, "aliyun-public-favorite", 0);
          log(`👍 第${i + 1}轮: 点赞(${okMark(likeOk)}) 收藏(${okMark(favOk)})`);
          if (i === 0) {
            const cOk = await addComment(cookie, articleId);
            const sOk = await likeOrNotLike(cookie, articleId, "aliyun-public-share", 0);
            log(`💬 第一轮: 评论(${okMark(cOk)}) 分享(${okMark(sOk)})`);
          }
        }
        // 投票：抽到的问答没有可投票回答时，换一个再试，最多 3 次
        let voted = false;
        for (let attempt = 0; attempt < 3 && !voted; attempt++) {
          const ask = await getAsk(cookie);
          if (!ask) break;
          const answerId = await getAskAnswerId(cookie, ask);
          if (answerId) {
            await voteAnswer(cookie, ask.id, answerId, (s) => log(`第${i + 1}轮 ${s}`));
            voted = true;
          }
        }
        if (!voted) log(`🗳 第${i + 1}轮: 问答无可投票回答，跳过`);
      } catch (e) { log(`第${i + 1}轮互动: 异常跳过`); }
      await randDelay();
    }
    if (String(getPref("aliyunWeb_scene", "true")) === "true") { try { await doScene(cookie, log); } catch (e) {} }
    if (String(getPref("aliyunWeb_video", "true")) === "true") { try { await playVideo(cookie, log); } catch (e) { log("🎬 视频任务: 异常跳过"); } }
  } else {
    // ===== 下午：领奖 + 收分 + 撤销互动 =====
    for (const [code, name] of TASK_GROUPS) {
      const gid = await getTaskGroupId(cookie, code);
      if (!gid) continue;
      gained += await assessAndReceive(cookie, gid, name, log);
      await randDelay();
    }
    const pendingRes = await api(cookie, "GET", "/score/pending/getUserTotalPendingScore", { params: { appCode: "developer" } });
    const pending = pendingRes && pendingRes.data !== undefined ? Number(pendingRes.data) || 0 : 0;
    const collect = await api(cookie, "GET", "/score/pending/receiveAllPendingScore", { params: { appCode: "developer" } });
    log(`💰 收分: 待收 ${pending}，收取结果 ${(collect && (collect.message || "已提交")) || "?"}`);
    try {
      // 实测结论（2026-12-02）：收藏记在 type=2 下（type=1 恒为 0）；两个 type 都查，合并去重后撤销
      const favors = [];
      const seenIds = new Set();
      for (const t of [2, 1]) {
        const r = await api(cookie, "GET", "/my/subscribe/listUserFavor", { params: { pageNum: 1, pageSize: 10, type: t } });
        const l = (r && r.data && r.data.list) || [];
        for (const it of l) { if (it.objectId && !seenIds.has(it.objectId)) { seenIds.add(it.objectId); favors.push(it); } }
      }
      log(`↩️ 待撤销列表: ${favors.length} 篇`);
      for (const item of favors) {
        if (!item.objectId) continue;
        await likeOrNotLike(cookie, item.objectId, "aliyun-public-like", 1);
        await likeOrNotLike(cookie, item.objectId, "aliyun-public-favorite", 1);
      }
      if (favors.length) log(`↩️ 已撤销 ${favors.length} 篇文章的点赞/收藏，明日可重新计数`);
    } catch (e) { log("↩️ 撤销互动: 异常跳过"); }
    if (String(getPref("aliyunWeb_scene", "true")) === "true") { try { await doScene(cookie, log); } catch (e) {} }
  }

  const endRes = await api(cookie, "GET", "/my/score/getUserScore", { params: { appCode: "developer" } });
  const endScore = endRes && endRes.data !== undefined ? Number(endRes.data) || 0 : null;
  const pendingEnd = await api(cookie, "GET", "/score/pending/getUserTotalPendingScore", { params: { appCode: "developer" } });
  const pendingEndVal = pendingEnd && pendingEnd.data !== undefined ? pendingEnd.data : "?";
  log(`账号${idx}: 本轮抽奖 ${gained} 积分，总积分 ${startScore !== null && endScore !== null ? `${startScore} → ${endScore}` : (endScore ?? "?")}，待收积分 ${pendingStart !== null && pendingEndVal !== "?" ? `${pendingStart} → ${pendingEndVal}` : pendingEndVal}`);
  summary.push(...logs.slice(-4));
  return logs;
}

// 自愈：旧版本曾把多次抓取用 @ 拼在一起，整串当 Cookie 会校验失败。
// 若存的是这种拼接串，逐段试哪一段能通过校验，留下能用的并改写为干净存储。
async function healLegacyStore(accounts) {
  if (accounts.length !== 1 || !accounts[0].token.includes("@")) return accounts;
  const whole = accounts[0].token;
  const candidates = [whole, ...whole.split("@").map((s) => s.trim()).filter(Boolean)];
  for (const cand of candidates) {
    const u = await api(cand, "GET", "/my/user/getUser");
    if (u && (u.data || u.success)) {
      if (cand !== whole) console.log("[阿里云社区] 已自动修复被拼坏的 Cookie 存储");
      const fixed = [{ token: cand, name: "" }];
      saveAccounts(fixed);
      return fixed;
    }
  }
  return accounts; // 都不通过，按原样走正常流程（会提示过期，需重新抓取）
}

async function main() {
  let accounts = loadAccounts();
  accounts = await healLegacyStore(accounts);
  if (!accounts.length) {
    $notify("阿里云社区", "❌ 没有 Cookie", "请先开 MitM，在阿里云 APP「首页→积分商城」打开一次自动抓取。");
    $done();
    return;
  }
  const seenUcc = new Set();
  const summary = [];
  for (let i = 0; i < accounts.length; i++) {
    await runAccount(accounts[i], i + 1, seenUcc, summary);
    if (i < accounts.length - 1) await sleep(2);
  }
  $notify("阿里云社区每日任务", "执行完毕", summary.slice(-8).join("\n") || "完成");
  $done();
}
