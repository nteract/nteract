import { createContext, useState } from "react";

export const CommentAuthorPictures = createContext(null);
export const ViewerProfile = createContext(null);

/** A profile image, or the caller's fallback when there is none or it fails to
 * load. The image is requested without a referrer, so the avatar's host
 * doesn't learn which Page is open. */
export function ProfilePicture({ imageUrl, fallback, className = "member-picker-avatar" }) {
  const [brokenUrl, setBrokenUrl] = useState(null);
  return imageUrl && brokenUrl !== imageUrl ? (
    <img
      className={className}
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
