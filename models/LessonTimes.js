import mongoose from "mongoose";

export const DEFAULT_TIMES = ["08:00", "08:50", "10:20", "11:10", "12:00", "14:00"];

const schema = new mongoose.Schema({ times: [String] });

export default mongoose.model("LessonTimes", schema);
