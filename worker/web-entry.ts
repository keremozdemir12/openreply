// Runs the worker inside a free "web service" (e.g. Render's free tier), which
// must bind a port. An uptime pinger hitting this URL keeps it from sleeping.
import http from "node:http";
import "./dm-worker";

const port = Number(process.env.PORT ?? 10000);

http
  .createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  })
  .listen(port, () => console.log(`[DM Worker] Health server on :${port}`));

// Render's free tier sleeps after 15 minutes without inbound traffic, and an
// external pinger can silently stop (it did on 2026-12-12, leaving DMs unsent
// for two days). Ping our own public URL as a fallback; Render sets
// RENDER_EXTERNAL_URL for web services.
const selfUrl = process.env.RENDER_EXTERNAL_URL;
if (selfUrl) {
  setInterval(() => {
    fetch(selfUrl).catch((error) =>
      console.warn(`[DM Worker] Self ping failed: ${error}`)
    );
  }, 10 * 60 * 1000);
}
