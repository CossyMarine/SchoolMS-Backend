// routes/kitchenRoutes.js
import express from "express";
import { protect, authorize, checkPermission } from "../Middlewares/auth.js";
import * as c from "../controllers/kitchenController.js";
import * as sm from "../controllers/staffMealController.js";
import { uploadMenuImage } from "../Config/cloudinary.js";

const router = express.Router();
router.use(protect, (req, res, next) => { req.body ||= {}; next(); });

const staff = (req, res, next) => c.isKitchenStaff(req.user)
  ? next() : res.status(403).json({ message: "You don't have access to this module" });
const admin = authorize("admin");
const staffManager = [authorize("admin", "moderator"), checkPermission("staffManagement")];
const photo = (req, res, next) => uploadMenuImage.single("image")(req, res, (err) => err
  ? res.status(400).json({ message: err.code === "LIMIT_FILE_SIZE" ? "Max file size is 5MB" : "Photo upload failed" })
  : next());

// admin only
router.get("/staff", admin, c.listStaff);
router.patch("/access/:userId", admin, c.setKitchenAccess);
router.get("/activity", admin, c.listActivity);

// support staff (no login), managed from Admin > Staff
router.get("/support", ...staffManager, sm.listSupport);
router.post("/support", ...staffManager, sm.addSupport);
router.patch("/support/:id", ...staffManager, sm.updateSupport);

router.use(staff);
router.post("/switch", c.logSwitch);
router.get("/overview", c.overview);
router.get("/headcount", c.getHeadcount);
router.get("/report", c.report);

// staff meals
router.get("/staff-meals", sm.listStaffMeals);
router.put("/staff-meals/:id", sm.setStaffMeals);

// store
router.get("/items", c.listItems);
router.post("/items", c.addItem);
router.post("/items/upload-image", photo, c.uploadItemImage);
router.patch("/items/:id", c.updateItem);
router.post("/items/:id/waste", c.waste);
router.post("/items/:id/count", c.count);
router.get("/moves", c.listMoves);
router.post("/moves/:id/reverse", c.reverseMove);
router.post("/batches/:batch/reverse", c.reverseBatch);
router.post("/receive", c.receive);
router.post("/issue", c.issue);

// meals and menu
router.post("/meals", c.addMeal);
router.patch("/meals/:id", c.updateMeal);
router.get("/dishes", c.listDishes);
router.post("/dishes", c.addDish);
router.patch("/dishes/:id", c.updateDish);
router.get("/menu", c.getMenu);
router.put("/menu", c.setMenu);
router.patch("/menu/repeats", c.pauseRepeats);
router.patch("/menu/rules/:id", c.updateRule);
router.delete("/menu/rules/:id", c.deleteRule);

// regular supplies
router.get("/supplies", c.listSupplies);
router.post("/supplies", c.addSupply);
router.put("/supplies/:id", c.updateSupply);
router.delete("/supplies/:id", c.deleteSupply);
router.post("/supplies/:id/receive", c.receiveSupply);
router.post("/supplies/:id/skip", c.skipSupply);

export default router;
