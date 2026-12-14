import Image from "next/image";

/**
 * Illustration slot. Each slot points at a file in /public/images — replace
 * those files with your own artwork (same name, or change `src`) and the
 * layout stays the same. Keep roughly the same aspect ratio.
 */
export function Art({
  src,
  alt,
  width,
  height,
  className = "",
  priority = false,
  sizes = "(max-width: 1023px) 100vw, 50vw",
}: {
  src: string;
  alt: string;
  width: number;
  height: number;
  className?: string;
  priority?: boolean;
  sizes?: string;
}) {
  return (
    <Image
      src={src}
      alt={alt}
      width={width}
      height={height}
      className={`art ${className}`}
      priority={priority}
      sizes={sizes}
      draggable={false}
      unoptimized={src.endsWith(".svg")}
    />
  );
}
