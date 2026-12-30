import { embedUrl } from "../../shared/stream.ts";

/** The event video. Only on the page while it is showing, so a hidden stream uses no data. */
export function Stream({ url, on }: { url: string; on: boolean }) {
  const src = embedUrl(url, window.location.hostname);
  if (!on) return <div className="stream-box">Video is off. Press V to turn it on.</div>;
  if (!src) return <div className="stream-box">No stream link yet. Press 0 to add one on the Setup screen.</div>;
  return (
    <iframe
      className="stream-box"
      src={src}
      title="Event stream"
      allow="autoplay; encrypted-media; fullscreen"
      referrerPolicy="strict-origin-when-cross-origin"
    />
  );
}
