// Stock movements
import { SportItem, SportMove } from "../../models/SportsRecords.js";
import { fail } from "./shared.js";

export async function stock(s, id, inc, guard = {}, message = "Not enough stock") {
  const item = await SportItem.findOneAndUpdate({ _id: id, ...guard }, { $inc: inc }, { new: true, session: s });
  return item || fail(message, 409);
}

export const move = (req, s, item, type, qty, extra = {}) =>
  SportMove.create([{
    item: item._id, itemName: item.name, type, qty,
    balance: { inStore: item.inStore, issuedOut: item.issuedOut, damaged: item.damaged },
    by: req.user._id, byName: req.user.fullName, ...extra,
  }], { session: s });

// units still with the borrower
export const left = (i) => i.qty - i.returned - i.damaged - i.lost - i.transferred;
