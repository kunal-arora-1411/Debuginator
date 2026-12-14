import { Art } from "./Art";

/**
 * The security illustration is three transparent layers drawn on one shared
 * 1600×1309 canvas (portal, monitor, ship). They stack into a single scene and
 * each floats a little on its own.
 */
export function SecurityArt({ images }: { images: string[] }) {
  return (
    <div className="security-art marketing fx-timeline" aria-hidden="true">
      {images.map((src, i) => (
        <Art key={src} src={src} alt="" width={1600} height={1309} className={`layer layer-${i}${i === 1 ? " fx fx-path" : ""}`} />
      ))}
    </div>
  );
}
