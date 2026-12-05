const DEFAULT_HISTORY_URL =
  "https://wtx.macminim6.online/v1/tx/lite-sessions?cp=R&cl=R&pf=web&at=7e3996b826aâ7db2232381fab5fb1e9";
const KV_STATE_KEY = "BETVIP_TX_STATE_V1";
const DEFAULT_KV_SAVE_LIMIT = 2000;

// Lưu lịch sử trong RAM của Worker isolate (không giới hạn số phiên trong bộ nhớ khi instance còn sống)
const memState = {
  loaded: false,
  rounds: [], // [{ session, result: "TAI"|"XIU", sum, dice, time }]
  evaluatedSessions: new Set(),
  pendingPrediction: null, // { phien_tiep_theo, du_doan, cau_hien_tai }
  win: 0,
  loss: 0,
  lastUpdated: null,
  lastError: null
};

async function loadState(env) {
  if (memState.loaded) return memState;

  if (env && env.ZEUSS_KV) {
    try {
      const raw = await env.ZEUSS_KV.get(KV_STATE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.rounds)) memState.rounds = parsed.rounds;
        if (Array.isArray(parsed.evaluatedSessions)) {
          memState.evaluatedSessions = new Set(parsed.evaluatedSessions);
        }
        if (parsed.pendingPrediction) {
          memState.pendingPrediction = parsed.pendingPrediction;
        }
        memState.win = Number(parsed.win) || 0;
        memState.loss = Number(parsed.loss) || 0;
        memState.lastUpdated = parsed.lastUpdated || null;
      }
    } catch (err) {
      memState.lastError = `KV load error: ${err?.message || err}`;
    }
  }

  memState.loaded = true;
  return memState;
}

// Chỉ lưu phần gọn nhẹ vào KV khi có phiên mới để tiết kiệm quota KV
async function persistState(env, ctx) {
  if (!env || !env.ZEUSS_KV) return;
  const kvLimit = Math.max(100, Number(env.KV_SAVE_LIMIT) || DEFAULT_KV_SAVE_LIMIT);
  const compact = JSON.stringify({
    rounds: memState.rounds.slice(-kvLimit),
    evaluatedSessions: Array.from(memState.evaluatedSessions).slice(-kvLimit),
    pendingPrediction: memState.pendingPrediction,
    win: memState.win,
    loss: memState.loss,
    lastUpdated: memState.lastUpdated
  });

  const task = env.ZEUSS_KV.put(KV_STATE_KEY, compact).catch((err) => {
    memState.lastError = `KV put error: ${err?.message || err}`;
  });

  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(task);
  } else {
    await task;
  }
}

function normalizeTX(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim().toUpperCase();
  if (["TAI", "TÀI", "T", "OVER", "BIG", "1"].includes(s)) return "TAI";
  if (["XIU", "XỈU", "X", "UNDER", "SMALL", "0"].includes(s)) return "XIU";
  if (s.includes("TÀI") || s.includes("TAI")) return "TAI";
  if (s.includes("XỈU") || s.includes("XIU")) return "XIU";
  return null;
}

function parseSessionNum(val) {
  const n = Number(String(val ?? "").replace(/[^0-9]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function extractRounds(payload) {
  const list = Array.isArray(payload)
    ? payload
    : payload?.data?.list ||
      payload?.data?.sessions ||
      payload?.data?.items ||
      payload?.data ||
      payload?.sessions ||
      payload?.list ||
      [];

  if (!Array.isArray(list)) return [];

  const rows = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;

    const session = parseSessionNum(
      item.session ??
        item.sessionId ??
        item.sid ??
        item.id ??
        item.round ??
        item.phien
    );
    if (!session) continue;

    let dice = [];
    if (Array.isArray(item.dice)) {
      dice = item.dice.map(Number).filter(Number.isFinite);
    } else if (Array.isArray(item.dices)) {
      dice = item.dices.map(Number).filter(Number.isFinite);
    } else if (item.d1 != null && item.d2 != null && item.d3 != null) {
      dice = [Number(item.d1), Number(item.d2), Number(item.d3)].filter(Number.isFinite);
    } else if (typeof item.resultRaw === "string" && item.resultRaw.length === 3) {
      dice = item.resultRaw.split("").map(Number).filter(Number.isFinite);
    }

    let sum = Number(item.sum ?? item.total ?? item.tong ?? item.score);
    if (!Number.isFinite(sum) && dice.length === 3) {
      sum = dice.reduce((a, b) => a + b, 0);
    }

    let result = normalizeTX(
      item.result ?? item.ket_qua ?? item.ketqua ?? item.kq ?? item.tx ?? item.side
    );
    if (!result && Number.isFinite(sum)) {
      result = sum >= 11 ? "TAI" : "XIU";
    }
    if (!result) continue;

    rows.push({
      session,
      result,
      sum: Number.isFinite(sum) ? sum : null,
      dice: dice.length === 3 ? dice : null,
      time: item.time || item.createdAt || item.timestamp || new Date().toISOString()
    });
  }

  rows.sort((a, b) => a.session - b.session);
  return rows;
}

function getCurrentBridge(rounds) {
  if (!rounds.length) return "Chưa có dữ liệu cầu";
  const recent = rounds.slice(-12).map((r) => (r.result === "TAI" ? "T" : "X"));

  let streak = 1;
  for (let i = recent.length - 1; i > 0; i--) {
    if (recent[i] === recent[i - 1]) streak++;
    else break;
  }

  let alt = 1;
  for (let i = recent.length - 1; i > 0; i--) {
    if (recent[i] !== recent[i - 1]) alt++;
    else break;
  }

  const chainStr = recent.join("-");
  const sideLabel = recent[recent.length - 1] === "T" ? "Tài" : "Xỉu";

  if (streak >= 3) {
    return `Bệt ${sideLabel} ${streak} nhịp (${chainStr})`;
  }
  if (alt >= 4) {
    return `Cầu 1-1 ${alt} nhịp (${chainStr})`;
  }
  return `Cầu nhịp ${streak} (${chainStr})`;
}

/**
 * Thuật toán tổng hợp thông minh:
 * 1. Markov bậc 1 (30%)
 * 2. Markov bậc 2 (25%)
 * 3. Phân tích cầu bệt / cầu 1-1 (25%)
 * 4. Cân bằng tỷ lệ cửa & điểm số 30 phiên gần nhất (20%)
 */
function computeSmartPrediction(rounds) {
  if (!rounds.length) {
    return {
      phien_tiep_theo: null,
      du_doan: "TÀI",
      cau_hien_tai: "Chưa có lịch sử"
    };
  }

  const latest = rounds[rounds.length - 1];
  const nextSession = latest.session + 1;
  const seq = rounds.map((r) => r.result);
  const last = seq[seq.length - 1];

  let taiScore = 0;
  let xiuScore = 0;

  // 1. Markov bậc 1
  let m1T = 0;
  let m1X = 0;
  for (let i = 0; i < seq.length - 1; i++) {
    if (seq[i] === last) {
      if (seq[i + 1] === "TAI") m1T++;
      else m1X++;
    }
  }
  if (m1T + m1X > 0) {
    const pT = m1T / (m1T + m1X);
    taiScore += pT * 30;
    xiuScore += (1 - pT) * 30;
  } else {
    taiScore += 15;
    xiuScore += 15;
  }

  // 2. Markov bậc 2
  if (seq.length >= 3) {
    const prev = seq[seq.length - 2];
    let m2T = 0;
    let m2X = 0;
    for (let i = 0; i < seq.length - 2; i++) {
      if (seq[i] === prev && seq[i + 1] === last) {
        if (seq[i + 2] === "TAI") m2T++;
        else m2X++;
      }
    }
    if (m2T + m2X > 0) {
      const pT2 = m2T / (m2T + m2X);
      taiScore += pT2 * 25;
      xiuScore += (1 - pT2) * 25;
    } else {
      taiScore += 12.5;
      xiuScore += 12.5;
    }
  } else {
    taiScore += 12.5;
    xiuScore += 12.5;
  }

  // 3. Cầu bệt / cầu 1-1
  let streak = 1;
  for (let i = seq.length - 1; i > 0; i--) {
    if (seq[i] === seq[i - 1]) streak++;
    else break;
  }
  let alt = 1;
  for (let i = seq.length - 1; i > 0; i--) {
    if (seq[i] !== seq[i - 1]) alt++;
    else break;
  }

  if (alt >= 4) {
    const flip = last === "TAI" ? "XIU" : "TAI";
    if (flip === "TAI") {
      taiScore += 18;
      xiuScore += 7;
    } else {
      xiuScore += 18;
      taiScore += 7;
    }
  } else if (streak >= 4) {
    const flip = last === "TAI" ? "XIU" : "TAI";
    if (flip === "TAI") {
      taiScore += 15;
      xiuScore += 10;
    } else {
      xiuScore += 15;
      taiScore += 10;
    }
  } else if (last === "TAI") {
    taiScore += 15.5;
    xiuScore += 9.5;
  } else {
    xiuScore += 15.5;
    taiScore += 9.5;
  }

  // 4. Cân bằng tỷ lệ cửa & điểm tổng 30 phiên gần nhất
  const winSlice = rounds.slice(-30);
  const tCount = winSlice.filter((r) => r.result === "TAI").length;
  const ratioT = winSlice.length > 0 ? tCount / winSlice.length : 0.5;

  let baseT = 10;
  if (ratioT > 0.65) baseT = 6.5;
  else if (ratioT < 0.35) baseT = 13.5;

  const sums = winSlice.map((r) => r.sum).filter((v) => typeof v === "number");
  let sumAdj = 0;
  if (sums.length >= 3) {
    const avg5 = sums.slice(-5).reduce((a, b) => a + b, 0) / Math.min(5, sums.length);
    if (avg5 >= 11) sumAdj = 3.5;
    else if (avg5 <= 10) sumAdj = -3.5;
  }

  const finalT = Math.min(20, Math.max(0, baseT + sumAdj));
  taiScore += finalT;
  xiuScore += 20 - finalT;

  return {
    phien_tiep_theo: nextSession,
    du_doan: taiScore >= xiuScore ? "TÀI" : "XỈU",
    cau_hien_tai: getCurrentBridge(rounds)
  };
}

async function syncBetvip(env, ctx) {
  await loadState(env);
  const upstreamUrl = (env && env.BETVIP_HISTORY_URL) || DEFAULT_HISTORY_URL;

  try {
    const res = await fetch(upstreamUrl, {
      headers: {
        Accept: "application/json, text/plain, */*",
        "User-Agent": "Mozilla/5.0 (Cloudflare-Worker-BetvipTX/1.0)"
      },
      signal: AbortSignal.timeout(7000)
    });

    if (!res.ok) {
      throw new Error(`Upstream HTTP ${res.status}`);
    }

    const json = await res.json();
    const incoming = extractRounds(json);
    if (!incoming.length) return;

    const mapBySession = new Map(memState.rounds.map((r) => [r.session, r]));
    const added = [];

    for (const row of incoming) {
      if (!mapBySession.has(row.session)) {
        mapBySession.set(row.session, row);
        added.push(row);
      }
    }

    if (!added.length) {
      if (!memState.pendingPrediction && memState.rounds.length) {
        memState.pendingPrediction = computeSmartPrediction(memState.rounds);
        await persistState(env, ctx);
      }
      return;
    }

    added.sort((a, b) => a.session - b.session);

    for (const round of added) {
      const pred = memState.pendingPrediction;
      if (
        pred &&
        pred.phien_tiep_theo === round.session &&
        !memState.evaluatedSessions.has(round.session)
      ) {
        memState.evaluatedSessions.add(round.session);
        if (pred.du_doan === round.result) {
          memState.win += 1;
        } else {
          memState.loss += 1;
        }
      }
    }

    memState.rounds = Array.from(mapBySession.values()).sort((a, b) => a.session - b.session);
    memState.pendingPrediction = computeSmartPrediction(memState.rounds);
    memState.lastUpdated = new Date().toISOString();
    memState.lastError = null;

    await persistState(env, ctx);
  } catch (err) {
    memState.lastError = err?.message || String(err);
  }
}

function buildPayload() {
  const pred = memState.pendingPrediction || computeSmartPrediction(memState.rounds);
  const total = memState.win + memState.loss;
  const winRate = total > 0 ? (memState.win / total) * 100 : 0;
  const lossRate = total > 0 ? (memState.loss / total) * 100 : 0;

  return {
    owner: "@CSKHZEUSS9",
    GAME_BETVIP: "BETVIP",
    TABBLE_TAIXIU: "TAIXIU",
    PHIEN_TIEP_THEO: pred.phien_tiep_theo,
    DU_DOAN: pred.du_doan,
    TI_LE_DUNG: `${winRate.toFixed(1)}%`,
    TI_LE_SAI: `${lossRate.toFixed(1)}%`,
    WIN: memState.win,
    LOSS: memState.loss,
    CAU_HIEN_TAI: pred.cau_hien_tai
  };
}

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Cache-Control": "no-store"
    }
  });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        }
      });
    }

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    if (["/", "/dudoan", "/betvip", "/api/betvip/tx"].includes(pathname)) {
      await syncBetvip(env, ctx);
      return jsonResp(buildPayload(), 200);
    }

    if (pathname === "/health") {
      await loadState(env);
      return jsonResp(
        {
          ok: true,
          owner: "@CSKHZEUSS9",
          GAME_BETVIP: "BETVIP",
          TABBLE_TAIXIU: "TAIXIU",
          stored_rounds: memState.rounds.length,
          last_updated: memState.lastUpdated,
          last_error: memState.lastError
        },
        200
      );
    }

    return jsonResp({ ok: false, message: "Not found" }, 404);
  }
};
