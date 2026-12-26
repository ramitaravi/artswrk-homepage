import { useState } from "react";

/**
 * A hiring company's logo, shown whole (never cropped) on white, falling back
 * to initials when there is no logo or it fails to load. Size it with className.
 */
export default function BrandLogo({
  name,
  logo,
  className = "w-14 h-14 rounded-xl",
  imgClassName = "p-1",
}: {
  name: string;
  logo?: string | null;
  className?: string;
  imgClassName?: string;
}) {
  const [failed, setFailed] = useState(false);
  const initials = name.split(" ").map((w) => w[0]).join("").slice(0, 2).toUpperCase();

  if (logo && !failed) {
    return (
      <div className={`${className} flex-shrink-0 overflow-hidden bg-white border border-gray-100 flex items-center justify-center`}>
        <img
          src={logo.startsWith("//") ? `https:${logo}` : logo}
          alt={name}
          loading="lazy"
          className={`w-full h-full object-contain ${imgClassName}`}
          onError={() => setFailed(true)}
        />
      </div>
    );
  }
  return (
    <div className={`${className} flex-shrink-0 flex items-center justify-center font-semibold text-white artist-grad-bg`}>
      {initials}
    </div>
  );
}
