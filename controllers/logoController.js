// controllers/logoController.js
import School from "../models/School.js";

/**
 * @route   POST /api/settings/logo
 * @desc    Upload the school logo (form field "logo")
 * @access  Private (admin)
 */
export const uploadLogo = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: "Choose an image" });

    const school = await School.getConfig();
    school.logoUrl = req.file.path;
    await school.save();

    res.status(201).json({ url: school.logoUrl });
  } catch (err) {
    res.status(500).json({ message: "Failed to save logo", error: err.message });
  }
};
