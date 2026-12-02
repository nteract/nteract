// @ts-check
import { createContext, useState } from "react";

/**
 * @typedef {{
 *   principal?: string;
 *   picture?: string | null;
 *   displayName?: string;
 *   email?: string;
 * }} ViewerProfileValue
 * @typedef {{
 *   imageUrl?: string | null;
 *   fallback: import("react").ReactNode;
 *   className?: string;
 * }} ProfilePictureProps
 */

export const CommentAuthorPictures = createContext(
  /** @type {ReadonlyMap<string, string> | null} */ (null),
);
export const ViewerProfile = createContext(/** @type {ViewerProfileValue | null} */ (null));

/** A profile image, or the caller's fallback when there is none or it fails to
 * load. The image is requested without a referrer, so the avatar's host
 * doesn't learn which Page is open.
 * @param {ProfilePictureProps} props */
export function ProfilePicture({ imageUrl, fallback, className = "member-picker-avatar" }) {
  const [brokenUrl, setBrokenUrl] = useState(/** @type {string | null} */ (null));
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
