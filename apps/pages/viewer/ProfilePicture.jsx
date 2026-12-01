import { useState } from "react";

/** A profile image, or the caller's fallback when there is none or it fails to
 * load. The image is requested without a referrer, so the avatar's host
 * doesn't learn which Page is open. */
export function ProfilePicture({ imageUrl, fallback }) {
  const [brokenUrl, setBrokenUrl] = useState(null);
  return imageUrl && brokenUrl !== imageUrl ? (
    <img
      className="member-picker-avatar"
      src={imageUrl}
      alt=""
      referrerPolicy="no-referrer"
      loading="lazy"
      decoding="async"
      onError={() => setBrokenUrl(imageUrl)}
    />
  ) : (
    fallback
  );
}
