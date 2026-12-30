// models/KitchenRecords.js — school kitchen: store, meals, menu, supplies
import mongoose from "mongoose";

const { Schema, model } = mongoose;
const ref = (name) => ({ type: Schema.Types.ObjectId, ref: name });
export const GROUPS = ["all", "boarder", "day", "none"];
export const ORIGINS = ["bought", "farm", "government", "donation"]; // where food comes from
export const STAFF_MODES = ["same", "own", "none"]; // what staff eat at a meal

const itemSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    unit: { type: String, required: true, trim: true, maxlength: 20 }, // smallest unit issued
    packs: [{ // 1 sack = 90 kg
      _id: false,
      name: String,
      size: Number,
      price: Number, // usual buying price per pack, pre-fills the delivery cost
      imageUrl: String,
      imagePublicId: String,
    }],
    imageUrl: String,
    imagePublicId: String,
    reorderLevel: { type: Number, default: 0, min: 0 },
    stock: { type: Number, default: 0, min: 0 }, // changed only through moves
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);
itemSchema.index({ name: 1 }, { unique: true, collation: { locale: "en", strength: 2 } });

// stock ledger: rows are never deleted, only reversed
const moveSchema = new Schema(
  {
    item: { ...ref("KitchenItem"), required: true },
    type: { type: String, enum: ["receive", "issue", "waste", "count", "reversal"], required: true },
    qty: { type: Number, required: true }, // signed, in base units
    cost: { type: Number, default: 0 }, // receive: paid. issue/waste: value used
    origin: { type: String, enum: ORIGINS }, // receive only
    supplier: String, // shop, farm unit, agency or donor
    note: String,
    expiry: String, // YYYY-MM-DD
    date: { type: String, required: true },
    supply: ref("KitchenSupply"),
    service: {
      meal: String,
      group: { type: String, enum: GROUPS },
      classes: [ref("Class")],
      students: Number,
      staff: Number,
      extras: Number,
      away: Number,
      eaters: Number, // everyone, staff included
      issuedTo: String,
    },
    batch: Schema.Types.ObjectId, // lines saved together
    by: { ...ref("User"), required: true },
    byName: String,
    reversedAt: Date,
    reversalOf: ref("KitchenMove"),
  },
  { timestamps: true }
);
moveSchema.index({ date: -1, createdAt: -1 });
moveSchema.index({ item: 1, type: 1 });
moveSchema.index({ reversalOf: 1 }, { unique: true, sparse: true });

const mealSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 40 },
    time: { type: String, required: true },
    group: { type: String, enum: GROUPS, default: "all" },
    weekendGroup: { type: String, enum: GROUPS, default: "boarder" },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);
mealSchema.index({ name: 1 }, { unique: true, collation: { locale: "en", strength: 2 } });

const dishSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    per100: [{ _id: false, item: ref("KitchenItem"), qty: Number }],
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

// weekly repeat: weekday + from. one date: date (dish null = no dish that day)
const menuSchema = new Schema(
  {
    meal: { ...ref("KitchenMeal"), required: true },
    weekday: { type: Number, default: null },
    date: { type: String, default: null },
    from: String,
    dish: { ...ref("KitchenDish"), default: null },
    staffMode: { type: String, enum: STAFF_MODES, default: "same" },
    staffDish: { ...ref("KitchenDish"), default: null }, // only when staffMode is "own"
    paused: { type: Boolean, default: false },
  },
  { timestamps: true }
);
menuSchema.index({ meal: 1, weekday: 1, date: 1 }, { unique: true });

const supplySchema = new Schema(
  {
    item: { ...ref("KitchenItem"), required: true },
    origin: { type: String, enum: ORIGINS, default: "bought" },
    source: { type: String, required: true, trim: true, maxlength: 80 },
    days: [Number], // 0 = Sunday
    qty: { type: Number, required: true },
    time: String,
    paused: { type: Boolean, default: false },
    skipped: [String], // dates marked "not received"
  },
  { timestamps: true }
);

export const KitchenItem = model("KitchenItem", itemSchema);
export const KitchenMove = model("KitchenMove", moveSchema);
export const KitchenMeal = model("KitchenMeal", mealSchema);
export const KitchenDish = model("KitchenDish", dishSchema);
export const KitchenMenu = model("KitchenMenu", menuSchema);
export const KitchenSupply = model("KitchenSupply", supplySchema);
