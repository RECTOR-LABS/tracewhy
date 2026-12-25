# PARKED — 2026-12-25

Hackathon lost; announcement published. Site stays live as portfolio at tracewhy.rectorspace.com.

Stopped: all 3 `crons` in vercel.json (scheduler tick, delivery sweep, lag-refresh). No local processes were running.

Restore: `cp vercel.json.parked-backup vercel.json` then redeploy with `vercel --prod`.
