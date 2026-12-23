import { ethers } from "ethers";
import {
  JUKE_TOKEN,
  serverRpcUrls,
  rpcRequest,
  rpcBatchRequest,
  fetchJson,
  resolveMedia,
  resolveMediaPair,
} from "@/lib/jukebox";
import knownPlays from "@/data/plays.json";

// Single server-side source of truth for everything the frontend shows:
// the piece currently on stage (with resolved media) plus the full play
// history. Built once per server instance, then kept fresh with one cheap
// startBlock() probe at most every CHECK_INTERVAL_MS — no matter how many
// visitors are hitting the API routes. A full rebuild (metadata fetch,
// media resolution, incremental log append) only runs when the probe says
// the stage actually changed hands.

const CHECK_INTERVAL_MS = 4_000;
// A just-confirmed play (fresh=1) may bypass the normal gate, but still at
// most once per second so the endpoint can't be abused into an RPC firehose.
const FRESH_INTERVAL_MS = 1_000;
// When new plays couldn't be loaded, try again this often.
const HISTORY_RETRY_MS = 30_000;
// Far more plays than ever happen between two snapshots of plays.json.
const MAX_WALK_STEPS = 100;

const jukeInterface = new ethers.utils.Interface([
  "function nowPlaying() view returns (string)",
  "function nftContract() view returns (address)",
  "function tokenId() view returns (uint256)",
  "function startBlock() view returns (uint256)",
  "function player() view returns (address)",
  "event NFTPlayed(address indexed player, address indexed nftContract, uint256 indexed tokenId, uint256 startBlock)",
]);
const PLAY_TOPIC = jukeInterface.getEventTopic("NFTPlayed");

let state = null; // { checkedAt, currentBlock, nowPlaying, plays, historyRetryAt }
let building = null; // in-flight refresh promise (stampede guard)

async function withRpcs(fn) {
  let lastError = null;
  for (const rpc of serverRpcUrls()) {
    try {
      return await fn(rpc);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("All RPCs failed");
}

const ethCall = (fnName, params = [], to = JUKE_TOKEN, iface = jukeInterface) =>
  withRpcs(async (rpc) => {
    const result = await rpcRequest(rpc, "eth_call", [
      { to, data: iface.encodeFunctionData(fnName, params) },
      "latest",
    ]);
    return iface.decodeFunctionResult(fnName, result)[0];
  });

/* --------------------------- ENS reverse lookup -------------------------- */

const ENS_REGISTRY = "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e";
const ensInterface = new ethers.utils.Interface([
  "function resolver(bytes32) view returns (address)",
  "function name(bytes32) view returns (string)",
  "function addr(bytes32) view returns (address)",
]);

// Reverse-resolve with forward verification (anyone can claim any reverse
// name, so we check the name actually points back at the address).
async function reverseEns(address) {
  try {
    const reverseNode = ethers.utils.namehash(
      address.slice(2).toLowerCase() + ".addr.reverse"
    );
    const reverseResolver = await ethCall(
      "resolver",
      [reverseNode],
      ENS_REGISTRY,
      ensInterface
    );
    if (!reverseResolver || reverseResolver === ethers.constants.AddressZero) {
      return null;
    }
    const name = await ethCall("name", [reverseNode], reverseResolver, ensInterface);
    if (!name) return null;

    const forwardNode = ethers.utils.namehash(name);
    const forwardResolver = await ethCall(
      "resolver",
      [forwardNode],
      ENS_REGISTRY,
      ensInterface
    );
    if (!forwardResolver || forwardResolver === ethers.constants.AddressZero) {
      return null;
    }
    const resolved = await ethCall("addr", [forwardNode], forwardResolver, ensInterface);
    return resolved?.toLowerCase() === address.toLowerCase() ? name : null;
  } catch (_) {
    return null;
  }
}

/* --------------------- Player names for the archive ---------------------- */

const ensCache = new Map(); // lowercased address -> verified name | null
const ensPending = new Set();

const applyKnownNames = () => {
  if (!state) return;
  state.plays = state.plays.map((play) => ({
    ...play,
    playerEns: ensCache.get(play.player.toLowerCase()) || null,
  }));
  const stageEns = ensCache.get(state.nowPlaying.playerAddress.toLowerCase());
  if (stageEns) state.nowPlaying.player = stageEns;
};

// Resolve each unique player once and patch the cached state as names land.
// The current stage player is always the last play, so this covers the
// placard too. Returns the resolution promise so a cold build can await it.
function resolvePlayerNames() {
  const plays = state?.plays;
  if (!plays) return Promise.resolve();

  applyKnownNames(); // fresh rebuilds get already-cached names right away

  const unresolved = [
    ...new Set(plays.map((play) => play.player.toLowerCase())),
  ].filter((address) => !ensCache.has(address) && !ensPending.has(address));
  if (!unresolved.length) return Promise.resolve();

  unresolved.forEach((address) => ensPending.add(address));
  return (async () => {
    // Concurrent per player — unique players number in the dozens at most,
    // and sequential resolution blows the cold-start budget.
    await Promise.all(
      unresolved.map(async (address) => {
        ensCache.set(address, await reverseEns(address));
        ensPending.delete(address);
      })
    );
    applyKnownNames();
  })().catch(() => {});
}

/* ------------------------------ Play history ----------------------------- */

const parseLogs = (logs) =>
  logs
    .map((log) => {
      const args = jukeInterface.parseLog({
        topics: log.topics,
        data: log.data,
      }).args;
      return {
        player: args.player,
        nftContract: args.nftContract,
        tokenId: args.tokenId.toString(),
        startBlock: args.startBlock.toNumber(),
        txHash: log.transactionHash || null,
      };
    })
    .sort((a, b) => a.startBlock - b.startBlock);

// Every play up to the last snapshot ships with the site (plays never change
// once mined), so a cold start only has to look up what came after it.
//
// The contract remembers when the current play started, and its state one
// block earlier says when the play before that started. Stepping back like
// this needs only single-block queries, which free RPCs accept. Don't replace
// it with one big log query: they reject the range, and cloudflare-eth.com
// answers but silently leaves out the newest plays.
async function walkBackPlays(currentStart, lastKnown) {
  const found = [];
  let block = currentStart;
  for (let step = 0; block > lastKnown; step++) {
    if (step >= MAX_WALK_STEPS) throw new Error("Too many plays to walk back");
    const at = "0x" + block.toString(16);
    const { plays, previous } = await withRpcs(async (rpc) => {
      const [logs, before] = await rpcBatchRequest(rpc, [
        {
          method: "eth_getLogs",
          params: [
            { address: JUKE_TOKEN, fromBlock: at, toBlock: at, topics: [PLAY_TOPIC] },
          ],
        },
        {
          method: "eth_call",
          params: [
            {
              to: JUKE_TOKEN,
              data: jukeInterface.encodeFunctionData("startBlock"),
            },
            "0x" + (block - 1).toString(16),
          ],
        },
      ]);
      // An RPC that lags behind has no log yet: let the next one try.
      if (!logs.length) throw new Error("No play found at block " + block);
      return {
        plays: parseLogs(logs),
        previous: jukeInterface
          .decodeFunctionResult("startBlock", before)[0]
          .toNumber(),
      };
    });
    if (previous >= block) throw new Error("Play history does not go back");
    found.unshift(...plays);
    block = previous;
  }
  return found;
}

// Full history up to the current play. Never throws: the piece on stage must
// not disappear because its history can't be loaded. `complete` is false when
// newer plays are missing, so the caller can try again later.
async function loadPlays(current) {
  // Plays without a tx are placeholders (see below), so they don't count.
  const known = (state?.plays || knownPlays).filter(
    (play) => play.txHash && play.startBlock <= current.startBlock
  );
  const lastKnown = known.length ? known[known.length - 1].startBlock : 0;

  let fresh = [];
  try {
    fresh = await walkBackPlays(current.startBlock, lastKnown);
  } catch (error) {
    console.error("play history incomplete:", error.message);
  }

  const plays = [...known, ...fresh];
  const complete = plays.some((play) => play.startBlock === current.startBlock);
  // The archive drops the last play as "still on stage", so a missing current
  // entry hides the piece that just left. Stand in for it until its log loads.
  if (!complete) plays.push({ ...current, txHash: null });
  return { plays, complete };
}

const historyRetryTime = (complete) =>
  complete ? null : Date.now() + HISTORY_RETRY_MS;

async function retryHistory() {
  if (!state.historyRetryAt || Date.now() < state.historyRetryAt) return;
  const { nftContract, tokenId, startBlock, playerAddress } = state.nowPlaying;
  const { plays, complete } = await loadPlays({
    player: playerAddress,
    nftContract,
    tokenId,
    startBlock,
  });
  state.plays = plays;
  state.historyRetryAt = historyRetryTime(complete);
  resolvePlayerNames();
}

/* --------------------------------- Rebuild ------------------------------- */

const timed = async (label, promise, timings) => {
  const start = Date.now();
  try {
    return await promise;
  } finally {
    timings.push(`${label} ${Date.now() - start}ms`);
  }
};

const CORE_FNS = ["nowPlaying", "nftContract", "tokenId", "startBlock", "player"];

// All contract state + block number in one batched round trip.
const fetchCore = () =>
  withRpcs(async (rpc) => {
    const results = await rpcBatchRequest(rpc, [
      ...CORE_FNS.map((fn) => ({
        method: "eth_call",
        params: [
          { to: JUKE_TOKEN, data: jukeInterface.encodeFunctionData(fn) },
          "latest",
        ],
      })),
      { method: "eth_blockNumber", params: [] },
    ]);
    const decoded = CORE_FNS.map(
      (fn, i) => jukeInterface.decodeFunctionResult(fn, results[i])[0]
    );
    return [...decoded, parseInt(results[CORE_FNS.length], 16)];
  });

async function rebuild() {
  const isCold = !state;
  const timings = [];
  const [tokenURI, nftContract, tokenId, startBlock, player, currentBlock] =
    await timed("core", fetchCore(), timings);

  const resolvePiece = async () => {
    let metadata = null;
    try {
      if (tokenURI.startsWith("data:")) {
        const commaIndex = tokenURI.indexOf(",");
        const body = tokenURI.substring(commaIndex + 1);
        const isBase64 = /;base64,/i.test(
          tokenURI.substring(0, commaIndex + 1)
        );
        metadata = JSON.parse(isBase64 ? atob(body) : decodeURIComponent(body));
      } else {
        metadata = await fetchJson(tokenURI);
      }
    } catch (_) {
      metadata = null;
    }
    const media =
      metadata && typeof metadata === "object"
        ? await resolveMediaPair(metadata)
        : { staticMedia: null, animMedia: null };
    return { metadata, ...media };
  };

  // The two network-bound chains are independent — run them concurrently
  // to keep the cold build well under serverless time limits.
  const [
    { metadata, staticMedia, animMedia },
    { plays, complete },
  ] = await Promise.all([
    timed("piece", resolvePiece(), timings),
    timed(
      "plays",
      loadPlays({
        player,
        nftContract,
        tokenId: tokenId.toString(),
        startBlock: startBlock.toNumber(),
      }),
      timings
    ),
  ]);

  state = {
    checkedAt: Date.now(),
    currentBlock,
    plays,
    historyRetryAt: historyRetryTime(complete),
    nowPlaying: {
      name: metadata?.name || null,
      nftContract,
      tokenId: tokenId.toString(),
      startBlock: startBlock.toNumber(),
      player,
      playerAddress: player,
      staticMedia,
      animMedia,
    },
  };

  // ENS is display sugar — normally resolved off the critical path, patching
  // the cached state as names land. But on a cold build the very first
  // response is the only one early visitors see, so wait for the names
  // (bounded, so a slow resolver can't stall the whole endpoint).
  const namesResolved = resolvePlayerNames();
  if (isCold) {
    await timed(
      "ens",
      Promise.race([
        namesResolved,
        new Promise((resolve) => setTimeout(resolve, 8_000)),
      ]),
      timings
    );
  }

  console.log("stage rebuild:", timings.join(", "));
}

// A still image hosted at an extensionless gateway URL can be cached as
// text/html when HEAD fails. That frames it in an iframe instead of
// object-fit, so re-sniff once while the same piece is still on view.
const looksLikeGuessedHtml = (media) => {
  if (!media || media.type !== "text/html") return false;
  const src = media.origin || media.url || "";
  try {
    return !/\.html?(?:$|[?#])/i.test(new URL(src).pathname);
  } catch (_) {
    return true;
  }
};

async function rescueMisclassifiedMedia() {
  if (!state?.nowPlaying || state.mediaRescueAttempted) return;
  const { staticMedia, animMedia } = state.nowPlaying;
  if (!looksLikeGuessedHtml(staticMedia) && !looksLikeGuessedHtml(animMedia)) {
    return;
  }
  state.mediaRescueAttempted = true;

  const updates = {};
  if (looksLikeGuessedHtml(staticMedia) && staticMedia.origin) {
    const rescued = await resolveMedia(staticMedia.origin);
    if (rescued) updates.staticMedia = rescued;
  }
  if (looksLikeGuessedHtml(animMedia) && animMedia.origin) {
    const rescued = await resolveMedia(animMedia.origin);
    if (rescued) updates.animMedia = rescued;
  }
  if (Object.keys(updates).length) {
    state.nowPlaying = { ...state.nowPlaying, ...updates };
  }
}

/* ------------------------------- Public API ------------------------------ */

export async function getStageState({ fresh = false } = {}) {
  const now = Date.now();

  const gate = fresh ? FRESH_INTERVAL_MS : CHECK_INTERVAL_MS;
  if (state && now - state.checkedAt < gate && !building) {
    await rescueMisclassifiedMedia();
    return state;
  }

  if (!building) {
    if (state) state.checkedAt = now; // even a failed probe waits 4s to retry
    building = (async () => {
      try {
        if (state) {
          // One batched round trip: "did the stage change?" + block height
          const [probeResult, blockHex] = await withRpcs((rpc) =>
            rpcBatchRequest(rpc, [
              {
                method: "eth_call",
                params: [
                  {
                    to: JUKE_TOKEN,
                    data: jukeInterface.encodeFunctionData("startBlock"),
                  },
                  "latest",
                ],
              },
              { method: "eth_blockNumber", params: [] },
            ])
          );
          state.currentBlock = parseInt(blockHex, 16);
          const probe = jukeInterface
            .decodeFunctionResult("startBlock", probeResult)[0]
            .toNumber();
          if (probe === state.nowPlaying.startBlock) {
            await Promise.all([rescueMisclassifiedMedia(), retryHistory()]);
            return state; // unchanged — cache stays valid
          }
        }
        await rebuild();
        return state;
      } finally {
        building = null;
      }
    })();
  }

  // A fresh request waits for the probe/rebuild so the caller gets the
  // post-transaction reality, not the pre-transaction cache.
  if (fresh) {
    try {
      return await building;
    } catch (error) {
      if (state) return state;
      throw error;
    }
  }

  // With a warm cache, serve it immediately while the probe/rebuild runs in
  // the background; cold visitors wait for the first build.
  if (state) {
    building.catch(() => {});
    await rescueMisclassifiedMedia();
    return state;
  }
  return building;
}
