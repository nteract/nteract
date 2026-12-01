// @ts-check
/**
 * The order a thread's messages were written in, read from the comments
 * document itself and not from any clock.
 *
 * A message is a map in the document (model/comments-doc.mjs), and
 * Automerge names every object by the operation that created it:
 * `<counter>@<actor>`. A writer's next counter is one more than the highest
 * it has seen, so a message written after its writer saw another always has
 * the higher counter, whatever either clock said. Two messages written
 * without sight of each other (one of them offline) compare by counter and
 * then by actor: an order every reader agrees on, though neither came
 * first.
 *
 * `createdAt` is its author's clock. It is shown to people and orders
 * nothing here: a reply from a clock that runs behind would otherwise sort
 * before the message it answers, and no reader would see it as new.
 */
import * as A from "@automerge/automerge/slim";

/** @typedef {{ counter: number; actor: string }} CreatedOrder */

/** Where `message` falls in creation order, `{ counter, actor }`. A value
 * that is not an object of a document sorts first.
 * @param {unknown} message
 * @returns {CreatedOrder}
 */
export function createdOrder(message) {
  const id = message && typeof message === "object" ? A.getObjectId(message) : null;
  const at = typeof id === "string" ? id.indexOf("@") : -1;
  const counter = typeof id === "string" && at > 0 ? Number(id.slice(0, at)) : NaN;
  return typeof id === "string" && Number.isSafeInteger(counter)
    ? { counter, actor: id.slice(at + 1) }
    : { counter: 0, actor: "" };
}

/** Compare two createdOrder values, earliest first.
 * @param {CreatedOrder} a
 * @param {CreatedOrder} b
 * @returns {number}
 */
export const byCreated = (a, b) =>
  a.counter - b.counter || (a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : 0);
