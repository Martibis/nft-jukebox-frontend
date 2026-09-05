"use client";
import { useEffect, useState } from "react";
import { getPlays, refreshPlays, getNftDisplay } from "@/lib/jukebox";

const PAGE_SIZE = 6;

const shortAddress = (value) => {
  if (!value) return "—";
  if (value.startsWith("0x") && value.length > 12) {
    return `${value.slice(0, 6)}…${value.slice(-4)}`;
  }
  return value;
};

// 19,320 → 19.3K, 2,450,000 → 2.5M — card meta has no room for long numbers
const compact = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});

const ArchiveCard = ({ entry }) => {
  const [meta, setMeta] = useState(null);
  const [failed, setFailed] = useState(false);
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getNftDisplay(entry.nftContract, entry.tokenId)
      .then((m) => !cancelled && setMeta(m))
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, [entry.nftContract, entry.tokenId]);

  const resolved = failed || meta != null;
  const openseaUrl = `https://opensea.io/assets/ethereum/${entry.nftContract}/${entry.tokenId}`;

  const linkOrSpan = (href, title, children) =>
    href ? (
      <a href={href} target="_blank" rel="noreferrer" title={title}>
        {children}
      </a>
    ) : (
      <span title={title}>{children}</span>
    );

  return (
    <article className="archive-card">
      <a
        className="thumb"
        href={openseaUrl}
        target="_blank"
        rel="noreferrer"
        aria-label="View this piece on OpenSea"
      >
        {meta?.image && !imgError ? (
          <img
            src={meta.image}
            alt={meta?.name || "Archived NFT"}
            loading="lazy"
            onError={() => setImgError(true)}
          />
        ) : (
          <span className="thumb-fallback">{resolved ? "···" : ""}</span>
        )}
      </a>
      <p className="a-name" title={meta?.name}>
        <a href={openseaUrl} target="_blank" rel="noreferrer">
          {meta?.name || (failed ? `#${entry.tokenId}` : "…")}
        </a>
      </p>
      <p className="a-meta">
        {linkOrSpan(
          entry.txHash ? `https://etherscan.io/tx/${entry.txHash}` : null,
          `On view for ${entry.blocksHeld.toLocaleString("en-US")} blocks — view the play transaction`,
          `${compact.format(entry.blocksHeld)} blocks`
        )}
      </p>
      <p className="a-meta">
        {linkOrSpan(
          entry.payoutTxHash
            ? `https://etherscan.io/tx/${entry.payoutTxHash}`
            : null,
          `${entry.earned.toLocaleString("en-US")} $JUKE earned — view the payout transaction`,
          `${compact.format(entry.earned)} $JUKE`
        )}
      </p>
      <p className="a-meta a-player">
        {linkOrSpan(
          `https://etherscan.io/address/${entry.player}`,
          entry.player,
          `by ${entry.playerEns || shortAddress(entry.player)}`
        )}
      </p>
    </article>
  );
};

const Archive = () => {
  const [entries, setEntries] = useState(null);
  const [visible, setVisible] = useState(PAGE_SIZE);

  useEffect(() => {
    let cancelled = false;
    let loadTimer = null;
    let syncTimer = null;
    let newestKnown = 0; // startBlock of the newest play in our list
    let stageStart = 0; // startBlock the stage says is current
    let latestPlays = [];
    let fetchId = 0;
    let syncing = false;
    let syncTries = 0;

    // Drop the live piece by startBlock, not by "last row". A stale list
    // still ends with the piece that just left; slicing that off is what
    // hid it until a full refresh.
    const apply = (plays) => {
      latestPlays = plays;
      newestKnown = plays.length ? plays[plays.length - 1].startBlock : 0;
      const currentStart = stageStart || newestKnown;
      const timeline = plays.filter((play) => play.startBlock <= currentStart);
      if (
        currentStart &&
        !timeline.some((play) => play.startBlock === currentStart)
      ) {
        timeline.push({ startBlock: currentStart, txHash: null });
      }
      const previous = timeline.slice(0, -1).map((play, i) => {
        const next = timeline[i + 1];
        const blocksHeld = next.startBlock - play.startBlock;
        return {
          ...play,
          blocksHeld,
          earned: 120 * blocksHeld,
          // The $JUKE payout is lazy — it lands in the tx of the play that
          // took this piece off the stage.
          payoutTxHash: next.txHash || null,
        };
      });
      setEntries(previous.reverse());
    };

    // Ignore an in-flight stale /api/plays if a newer fresh=1 already landed.
    const accept = () => {
      const id = ++fetchId;
      return (plays) => {
        if (cancelled || id !== fetchId) return;
        apply(plays);
        maybeSync();
      };
    };

    const maybeSync = () => {
      if (!stageStart || newestKnown >= stageStart || syncing || syncTries >= 5) {
        return;
      }
      syncing = true;
      syncTries += 1;
      refreshPlays()
        .then(accept())
        .catch(() => {})
        .finally(() => {
          syncing = false;
          if (!cancelled && stageStart > newestKnown && syncTries < 5) {
            syncTimer = setTimeout(maybeSync, 2000);
          }
        });
    };

    const setStageStart = (startBlock) => {
      if (!startBlock || startBlock <= stageStart) return;
      stageStart = startBlock;
      syncTries = 0;
      if (latestPlays.length) apply(latestPlays);
      maybeSync();
    };

    const onNowPlaying = (e) => setStageStart(e?.detail?.startBlock);
    window.addEventListener("now-playing", onNowPlaying);

    // In case the stage event fired before this listener attached.
    fetch("/api/now-playing")
      .then((response) => response.json())
      .then((snap) => !cancelled && setStageStart(snap?.startBlock))
      .catch(() => {});

    // A transient /api/plays failure shouldn't hide the archive for the
    // whole session — retry a few times with backoff before giving up.
    const load = (attempt = 0) => {
      getPlays()
        .then(accept())
        .catch(() => {
          if (cancelled) return;
          if (attempt < 3) {
            loadTimer = setTimeout(() => load(attempt + 1), 4000 * (attempt + 1));
          } else {
            setEntries([]);
          }
        });
    };
    load();

    const onStageChange = () => {
      syncTries = 0;
      refreshPlays().then(accept()).catch(() => {});
    };
    window.addEventListener("jukebox-plays-changed", onStageChange);

    return () => {
      cancelled = true;
      clearTimeout(loadTimer);
      clearTimeout(syncTimer);
      window.removeEventListener("now-playing", onNowPlaying);
      window.removeEventListener("jukebox-plays-changed", onStageChange);
    };
  }, []);

  if (!entries || entries.length === 0) return null;

  return (
    <section id="archive" className="section archive" aria-label="Previously on stage">
      <div className="section-inner">
        <p className="eyebrow">Previously on stage</p>
        <div className="cards">
          {entries.slice(0, visible).map((entry) => (
            <ArchiveCard
              key={`${entry.startBlock}-${entry.nftContract}-${entry.tokenId}`}
              entry={entry}
            />
          ))}
        </div>
        {visible < entries.length && (
          <button
            type="button"
            className="load-more"
            onClick={() => setVisible((v) => v + PAGE_SIZE)}
          >
            Load more ({entries.length - visible} earlier)
          </button>
        )}
      </div>
    </section>
  );
};

export default Archive;
