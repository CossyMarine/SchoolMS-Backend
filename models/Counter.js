import mongoose from "mongoose";

const counterSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  seq: { type: Number, default: 0 },
});

// admission numbers run in one series that never restarts with a new year
const shared = (key) => (key.startsWith("admission-") ? "admission" : key);

counterSchema.statics.nextSequence = async function (key) {
  const counter = await this.findOneAndUpdate(
    { key: shared(key) },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  return counter.seq;
};

counterSchema.statics.peekNextSequence = async function (key) {
  const counter = await this.findOne({ key: shared(key) });
  return (counter?.seq || 0) + 1;
};

export default mongoose.model("Counter", counterSchema);
