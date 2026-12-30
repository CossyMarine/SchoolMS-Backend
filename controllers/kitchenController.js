// controllers/kitchenController.js
// The code lives in ./kitchen/; this file keeps the public imports unchanged.

export { isKitchenStaff } from "./kitchen/shared.js";
export { uploadItemImage, listItems, addItem, updateItem } from "./kitchen/items.js";
export { receive, issue, waste, count, reverseMove, reverseBatch, listMoves } from "./kitchen/stock.js";
export { getHeadcount, addMeal, updateMeal } from "./kitchen/meals.js";
export {
  listDishes, addDish, updateDish, getMenu, setMenu, updateRule, deleteRule, pauseRepeats,
} from "./kitchen/menu.js";
export {
  listSupplies, addSupply, updateSupply, deleteSupply, receiveSupply, skipSupply,
} from "./kitchen/supplies.js";
export { overview, report } from "./kitchen/reports.js";
export { listStaff, setKitchenAccess, logSwitch, listActivity } from "./kitchen/access.js";
