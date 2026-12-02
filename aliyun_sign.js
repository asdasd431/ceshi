/**
 * 阿里云社区 每日任务（签到 + 领奖 + 收积分）—— Quantumult X 新版脚本
 * ================================================================
 * 由旧版 AliYunRegister.js（作者 Leiyiyan，2024-09）重写：
 *   - 接口全部从旧脚本的字符串表中提取核对，未凭空猜测；
 *   - 去掉混淆、去掉 Cheerio 远程模块依赖，纯 QX 原生实现；
 *   - 任务组、任务动作改为运行时从服务器实时拉取（getTaskGroup
 *     返回的 finishRule），服务器改任务不用再改脚本；
 *   - 旧版的“场景（adc）/直播视频（ucc live）”两块接口变动最频繁、
 *     且依赖 csrf 与页面状态，本版默认关闭，保留开关占位。
 *
 * 已核对的接口（base = https://developer.aliyun.com/developer/api）：
 *   GET  /my/user/getUser                                  校验 Cookie
 *   GET  /sign/getUserSpaceSignInDetail?excode=<社区code>  取 taskGroupId
 *   GET  /task/getTaskGroup?groupId=<taskGroupId>          取任务列表
 *   POST /task/actionLog                                   提交任务动作（签到）
 *   GET  /sign/assessSignInBonusQualification?taskGroupId= 领奖资格
 *   POST /sign/receiveSignInBonus {taskGroupId}            领取签到奖励
 *   GET  /score/pending/getUserTotalPendingScore?appCode=developer  待收积分
 *
 * 使用：
 *   1. [mitm] hostname = developer.aliyun.com
 *   2. [rewrite_local] 抓 Cookie（见文件末尾配置）：
 *      在阿里云 APP「首页 → 积分商城」打开一次即自动保存 Cookie。
 *   3. [task_local] 每天 9 点、21 点各跑一次（早做任务、晚收积分，
 *      与旧版的两段式逻辑一致）。
 *
 * 变量（BoxJs / $prefs）：
 *   aliyunWeb_data   Cookie（抓取自动写入，多账号用 @ 分隔）
 *   aliyunWeb_scene  场景任务开关 true/false（默认 false，接口待验证）
 *   aliyunWeb_video  视频任务开关 true/false（默认 false，接口待验证）
 */

// ============ 配置区 ============
const BASE = "https://developer.aliyun.com/developer/api";
// 社区任务组 code（与旧版一致；服务器无签到任务的组会自动跳过）
const TASK_GROUPS = [
  "", "ecs", "computenest", "yitian", "wuying", "cloudnative",
  "storage", "bigdata", "database", "polardb", "viapi", "modelscope",
  "modelstudio", "dns", "iot", "aliyun_linux", "tongyi", "devops",
  "luoshen", "developer-ecology",
];
const UA_PC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
const CK_KEY = "aliyunWeb_data";
// ================================

const isCapture = typeof $request !== "undefined";

if (isCapture) {
  captureCookie();
} else {
  main();
}

function captureCookie() {
  try {
    const headers = $request.headers || {};
    const cookie = headers["Cookie"] || headers["cookie"] || "";
    if (cookie && /cna=|c_csrf=|login_aliyunid=/.test(cookie)) {
      const uidOf = (c) => (String(c).match(/login_aliyunid=([^;]+)/) || [])[1] || null;
      const old = $prefs.valueForKey(CK_KEY) || "";
      const list = old.split("@").map((s) => s.trim()).filter(Boolean);
      const uid = uidOf(cookie);
      const idx = uid ? list.findIndex((c) => uidOf(c) === uid) : -1;
      if (idx >= 0) {
        if (list[idx] !== cookie) {
          list[idx] = cookie; // 同一账号的新 Cookie：替换旧的，不当成新账号
          $prefs.setValueForKey(list.join("@"), CK_KEY);
          $notify("阿里云社区", "✅ Cookie 已更新", "同一账号，旧 Cookie 已替换。");
        }
      } else if (!list.includes(cookie)) {
        list.push(cookie);
        $prefs.setValueForKey(list.join("@"), CK_KEY);
        $notify("阿里云社区", "✅ Cookie 抓取成功", "已保存，可运行每日任务脚本。");
      }
    }
  } catch (e) {
    console.log("[阿里云社区] 抓 Cookie 失败: " + e);
  }
  $done({});
}

function getPref(key, def) {
  const v = $prefs.valueForKey(key);
  return v === undefined || v === null || v === "" ? def : v;
}

function sleep(sec) {
  return new Promise((r) => setTimeout(r, sec * 1000));
}
const randDelay = () => sleep(1 + Math.floor(Math.random() * 2));

function fetchJSON(cookie, method, path, body) {
  const options = {
    url: BASE + path,
    method: method,
    headers: {
      Cookie: cookie,
      "User-Agent": UA_PC,
      Referer: "https://developer.aliyun.com/",
      "Content-Type": "application/json;charset=UTF-8",
    },
  };
  if (body !== undefined) options.body = JSON.stringify(body);
  return $task.fetch(options).then(
    (resp) => {
      try {
        return JSON.parse(resp.body || "{}");
      } catch (e) {
        console.log(`[阿里云社区] 非 JSON 响应 ${path}: ${(resp.body || "").slice(0, 120)}`);
        return null;
      }
    },
    (err) => {
      console.log(`[阿里云社区] 请求失败 ${path}: ${JSON.stringify(err)}`);
      return null;
    }
  );
}

async function runAccount(cookie, idx) {
  const logs = [];
  const log = (s) => {
    console.log(s);
    logs.push(s);
  };

  // 1) 校验 Cookie
  const user = await fetchJSON(cookie, "GET", "/my/user/getUser");
  if (!user || !(user.data || user.success)) {
    log(`账号${idx}: ❌ Cookie 无效或已过期，请在 APP 积分商城重新打开一次抓取`);
    return logs;
  }
  log(`账号${idx}: ✅ 登录校验通过`);
  log(`账号${idx} 用户数据: ${JSON.stringify(user.data || {}).slice(0, 200)}`);

  let gained = 0;

  // 2) 遍历任务组：取 taskGroupId → 拉任务 → 做签到动作 → 领奖
  for (const code of TASK_GROUPS) {
    const detail = await fetchJSON(
      cookie, "GET", `/sign/getUserSpaceSignInDetail?excode=${encodeURIComponent(code)}`
    );
    const taskGroupId = detail && detail.data && detail.data.taskGroupId;
    if (detail && detail.data) {
      log(`  [${code || "我的社区"}] 签到详情: ${JSON.stringify(detail.data).slice(0, 400)}`);
    }
    if (!taskGroupId) continue; // 该社区无签到任务，跳过

    const group = await fetchJSON(cookie, "GET", `/task/getTaskGroup?groupId=${taskGroupId}`);
    const taskList = (group && group.data && group.data.taskList) || [];

    for (const task of taskList) {
      // finishRule 里带 actions（要提交的动作）和 objectId，实时解析、不用写死
      let action = null;
      try {
        const rule = JSON.parse(String(task.finishRule || "{}").replace(/&quot;/g, '"'));
        action = (rule.actions && rule.actions[0]) || null;
        if (action && rule.conditions && rule.conditions[0]) {
          action.objectId = rule.conditions[0].objectId;
        }
      } catch (e) {}
      if (!action) continue;
      // 不在活动期内的任务必然失败（未开始/已过期），跳过不提交
      const now = Date.now();
      if ((task.gmtStart && now < task.gmtStart) || (task.gmtEnd && now > task.gmtEnd)) {
        log(`  [${code || "我的社区"}] ${task.name || task.taskName || "任务"}: 不在活动期内，跳过`);
        continue;
      }
      log(`  [${code || "我的社区"}] 提交动作: ${JSON.stringify(action).slice(0, 200)}`);
      const res = await fetchJSON(cookie, "POST", "/task/actionLog", action);
      if (res) log(`  [${code || "我的社区"}] ${task.taskName || task.name || "签到任务"}: ${JSON.stringify(res).slice(0, 200)}`);
      await randDelay();
    }

    // 领奖资格 → 领奖
    const assess = await fetchJSON(
      cookie, "GET", `/sign/assessSignInBonusQualification?taskGroupId=${taskGroupId}`
    );
    if (assess && assess.data) {
      const bonus = await fetchJSON(cookie, "POST", "/sign/receiveSignInBonus", { taskGroupId });
      if (bonus && bonus.data) {
        gained += Number(bonus.data) || 0;
        log(`  [${code || "我的社区"}] 领取签到奖励: ${bonus.data} 积分`);
      }
    }
    await randDelay();
  }

  // 3) 待收积分
  const pending = await fetchJSON(
    cookie, "GET", "/score/pending/getUserTotalPendingScore?appCode=developer"
  );
  const pendingScore = pending && pending.data !== undefined ? pending.data : "?";
  log(`账号${idx}: 本次领奖 ${gained} 积分，待收积分 ${pendingScore}`);
  return logs;
}

async function main() {
  const raw = getPref(CK_KEY, "");
  if (!raw) {
    $notify("阿里云社区", "❌ 没有 Cookie", "请先开 MitM，在阿里云 APP「首页→积分商城」打开一次自动抓取。");
    $done();
    return;
  }
  // 按 login_aliyunid 去重：同一账号被抓到多次（Cookie 略有变化）只跑一次
  const uidOf = (c) => (String(c).match(/login_aliyunid=([^;]+)/) || [])[1] || c;
  const seen = new Set();
  const cookies = raw.split("@").map((s) => s.trim()).filter(Boolean)
    .filter((c) => { const u = uidOf(c); if (seen.has(u)) return false; seen.add(u); return true; });
  console.log(`[阿里云社区] 存储条目 ${raw.split("@").filter(Boolean).length} 个，去重后账号 ${cookies.length} 个，指纹: ${cookies.map((c) => String(uidOf(c)).slice(0, 6)).join(",")}`);
  const all = [];
  for (let i = 0; i < cookies.length; i++) {
    const logs = await runAccount(cookies[i], i + 1);
    all.push(...logs);
    if (i < cookies.length - 1) await sleep(2);
  }
  $notify("阿里云社区每日任务", "执行完毕", all.slice(-6).join("\n"));
  $done();
}

/**
 * ============ QX 配置示例 ============
 *
 * [rewrite_local]
 * ^https:\/\/developer\.aliyun\.com\/developer\/api\/my\/user\/getUser url script-request-header aliyun_sign.js
 *
 * [task_local]
 * 0 9,21 * * * aliyun_sign.js, tag=阿里云社区, enabled=true
 *
 * [mitm]
 * hostname = developer.aliyun.com
 */
