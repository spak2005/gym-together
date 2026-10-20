// Small reference table for photo estimates: energy (kcal), protein (g) and
// carbohydrate (g, "Carbohydrate, by difference", nutrient 205) per 100 g as
// prepared, from USDA FoodData Central, SR Legacy release 2018-04 (public
// domain; fdcId cited per row, all three extracted from the official CSV
// download for the same records). Used only when the model clearly identifies one of these
// foods; everything else falls back to the model's own (flagged) guess.
// Values describe a typical preparation, not any particular plate. `piece`
// is the USDA standard portion weight used when someone states a count
// ("2 eggs"); pieces vary in size, so counts get a wider allowance than grams.

// `includesCookingFat`: the USDA row is the food as fried, so frying fat is
// already in its values (fried egg 14.8 g fat/100 g vs 10.6 g boiled;
// restaurant fries; fried plantain). Cooking oil stated for such a food must
// not be added again.
export const FAT_KEYS = new Set(['olive_oil', 'cooking_oil', 'butter', 'mayonnaise']);

export const FOOD_SOURCE = 'USDA FoodData Central (SR Legacy 2018-04)';

export const FOODS = [
  { key: 'banana', fdcId: 173944, label: "banana", kcal: 89, protein: 1.09, carbs: 22.84, piece: { g: 118, label: '1 medium (7" to 7-7/8" long)' }, names: ["banana", "bananas"] },
  { key: 'apple', fdcId: 171688, label: "apple", kcal: 52, protein: 0.26, carbs: 13.81, piece: { g: 182, label: '1 medium (3" dia)' }, names: ["apple", "apples", "red apple", "green apple"] },
  { key: 'white_rice', fdcId: 168878, label: "plain white rice, cooked", kcal: 130, protein: 2.69, carbs: 28.17, names: ["rice", "white rice", "plain rice", "steamed rice", "boiled rice", "cooked rice", "bowl of rice"] },
  { key: 'brown_rice', fdcId: 169704, label: "brown rice, cooked", kcal: 123, protein: 2.74, carbs: 25.58, names: ["brown rice"] },
  { key: 'cheese_pizza', fdcId: 173292, label: "cheese pizza", kcal: 266, protein: 11.39, carbs: 33.33, piece: { g: 107, label: '1 slice (14" pizza)' }, names: ["pizza", "cheese pizza", "pizza slice", "slice of pizza", "margherita pizza"] },
  { key: 'fried_egg', fdcId: 173423, label: "fried egg", kcal: 196, protein: 13.61, carbs: 0.83, piece: { g: 46, label: '1 large egg' }, includesCookingFat: true, names: ["fried egg", "fried eggs"] },
  { key: 'boiled_egg', fdcId: 173424, label: "hard-boiled egg", kcal: 155, protein: 12.58, carbs: 1.12, piece: { g: 50, label: '1 large egg' }, names: ["boiled egg", "boiled eggs", "hard-boiled egg", "hard boiled egg"] },
  { key: 'scrambled_egg', fdcId: 172187, label: "scrambled egg", kcal: 149, protein: 9.99, carbs: 1.61, piece: { g: 61, label: '1 large egg' }, names: ["scrambled egg", "scrambled eggs"] },
  { key: 'omelette', fdcId: 172185, label: "plain omelette", kcal: 154, protein: 10.57, carbs: 0.64, piece: { g: 61, label: '1 large egg' }, names: ["omelette", "omelet", "plain omelette", "egg omelette"] },
  { key: 'french_fries', fdcId: 169836, label: "french fries", kcal: 289, protein: 3.49, carbs: 37.2, includesCookingFat: true, names: ["fries", "french fries", "potato fries"] },
  { key: 'chicken_breast', fdcId: 171477, label: "chicken breast, roasted, no skin", kcal: 165, protein: 31.02, carbs: 0, piece: { g: 172, label: '1 breast, bone and skin removed (2 × the USDA half-breast of 86 g)' }, names: ["chicken breast", "grilled chicken", "roast chicken breast"] },
  { key: 'chicken_thigh', fdcId: 172388, label: "chicken thigh, roasted, no skin", kcal: 179, protein: 24.76, carbs: 0, piece: { g: 116, label: '1 thigh without skin' }, names: ["chicken thigh", "chicken thighs"] },
  { key: 'white_bread', fdcId: 174924, label: "white bread", kcal: 266, protein: 8.85, carbs: 49.42, piece: { g: 29, label: '1 slice' }, names: ["bread", "white bread", "sandwich bread"] },
  { key: 'wholewheat_bread', fdcId: 172688, label: "whole-wheat bread", kcal: 252, protein: 12.45, carbs: 42.71, piece: { g: 32, label: '1 slice' }, names: ["whole wheat bread", "wholewheat bread", "brown bread", "wholemeal bread"] },
  { key: 'oatmeal', fdcId: 173905, label: "oatmeal/porridge made with water", kcal: 71, protein: 2.54, carbs: 12, names: ["oatmeal", "porridge"] },
  { key: 'whole_milk', fdcId: 171265, label: "whole milk", kcal: 61, protein: 3.15, carbs: 4.8, names: ["milk", "whole milk", "glass of milk"] },
  { key: 'plain_yogurt', fdcId: 171284, label: "plain whole-milk yogurt", kcal: 61, protein: 3.47, carbs: 4.66, names: ["yogurt", "yoghurt", "plain yogurt"] },
  { key: 'greek_yogurt', fdcId: 171304, label: "plain Greek yogurt, whole milk", kcal: 97, protein: 9, carbs: 3.98, names: ["greek yogurt", "greek yoghurt"] },
  { key: 'pasta', fdcId: 169737, label: "plain pasta, cooked", kcal: 158, protein: 5.8, carbs: 30.86, names: ["pasta", "plain pasta", "macaroni"] },
  { key: 'spaghetti_meat_sauce', fdcId: 172089, label: "spaghetti with meat sauce", kcal: 90, protein: 5.05, carbs: 15.24, names: ["spaghetti bolognese", "spaghetti with meat sauce", "bolognese", "pasta bolognese"] },
  { key: 'boiled_potato', fdcId: 170440, label: "boiled potato", kcal: 86, protein: 1.71, carbs: 20.01, piece: { g: 167, label: '1 medium (2-1/4" to 3-1/4" dia)' }, names: ["boiled potato", "boiled potatoes"] },
  { key: 'sweet_potato', fdcId: 168483, label: "baked sweet potato", kcal: 90, protein: 2.01, carbs: 20.71, piece: { g: 114, label: '1 medium (2" dia, 5" long, raw)' }, names: ["sweet potato", "sweet potatoes"] },
  { key: 'black_beans', fdcId: 173735, label: "black beans, cooked", kcal: 132, protein: 8.86, carbs: 23.71, names: ["black beans"] },
  { key: 'lentils', fdcId: 172421, label: "lentils, cooked", kcal: 116, protein: 9.02, carbs: 20.13, names: ["lentils", "dal", "dhal"] },
  { key: 'ground_beef', fdcId: 174033, label: "ground beef 85% lean, cooked", kcal: 232, protein: 24.62, carbs: 0, piece: { g: 83, label: '1 patty (from 1/4 lb raw)' }, names: ["ground beef", "minced beef", "beef mince", "burger patty", "beef patty"] },
  { key: 'salmon', fdcId: 175168, label: "salmon, cooked", kcal: 206, protein: 22.1, carbs: 0, names: ["salmon", "salmon fillet"] },
  { key: 'peanut_butter', fdcId: 172470, label: "peanut butter", kcal: 598, protein: 22.21, carbs: 22.31, names: ["peanut butter"] },
  { key: 'avocado', fdcId: 171705, label: "avocado", kcal: 160, protein: 2, carbs: 8.53, piece: { g: 201, label: '1 avocado' }, names: ["avocado", "avocados"] },
  { key: 'orange', fdcId: 169097, label: "orange", kcal: 47, protein: 0.94, carbs: 11.75, piece: { g: 131, label: '1 fruit (2-5/8" dia)' }, names: ["orange", "oranges"] },
  { key: 'fried_plantain', fdcId: 168200, label: "fried ripe plantain", kcal: 236, protein: 1.42, carbs: 40.77, includesCookingFat: true, names: ["fried plantain", "dodo"] },
  { key: 'yam', fdcId: 170072, label: "yam, boiled", kcal: 116, protein: 1.49, carbs: 27.48, names: ["yam", "boiled yam"] },
  { key: 'broccoli', fdcId: 169967, label: "broccoli, boiled", kcal: 35, protein: 2.38, carbs: 7.18, names: ["broccoli"] },
  { key: 'zucchini', fdcId: 169292, label: "zucchini, cooked", kcal: 15, protein: 1.14, carbs: 2.69, names: ["zucchini", "courgette", "grilled zucchini"] },
  { key: 'almonds', fdcId: 170567, label: "almonds", kcal: 579, protein: 21.15, carbs: 21.55, names: ["almonds"] },
  // Added fats and sweeteners people often state ("fried in 1 tbsp oil"), so a
  // stated amount is computed from a reference instead of being dropped.
  // Common cooking oils share the same values (884 kcal, 0 protein, 0 carbs per
  // 100 g); "cooking oil" uses USDA's canola row and says so in its label.
  { key: 'olive_oil', fdcId: 171413, label: "olive oil", kcal: 884, protein: 0, carbs: 0, exactNameOnly: true, names: ["olive oil", "extra virgin olive oil"] },
  { key: 'cooking_oil', fdcId: 172336, label: "cooking oil (USDA canola values)", kcal: 884, protein: 0, carbs: 0, exactNameOnly: true, names: ["oil", "cooking oil", "vegetable oil", "sunflower oil", "canola oil", "rapeseed oil", "frying oil"] },
  { key: 'butter', fdcId: 173410, label: "butter, salted", kcal: 717, protein: 0.85, carbs: 0.06, exactNameOnly: true, names: ["butter", "salted butter"] },
  { key: 'mayonnaise', fdcId: 171009, label: "mayonnaise", kcal: 680, protein: 0.96, carbs: 0.57, exactNameOnly: true, names: ["mayonnaise", "mayo"] },
  { key: 'sugar', fdcId: 169655, label: "granulated sugar", kcal: 387, protein: 0, carbs: 99.98, exactNameOnly: true, names: ["sugar", "white sugar", "table sugar"] },
  { key: 'honey', fdcId: 169640, label: "honey", kcal: 304, protein: 0.3, carbs: 82.4, exactNameOnly: true, names: ["honey"] },
];

const byKey = new Map(FOODS.map((f) => [f.key, f]));
const byName = new Map(FOODS.flatMap((f) => f.names.map((n) => [n, f])));

export const FOOD_KEYS = FOODS.map((f) => f.key);

const normalize = (s) => String(s || '').toLowerCase().replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();

const GENERIC = new Set(['cooked', 'fried', 'boiled', 'baked', 'roasted', 'grilled', 'plain', 'with', 'and', 'of', 'the', 'a', 'no', 'skin', 'whole', 'slice', 'raw']);
// Size, serving and freshness words say nothing about what the food is.
const DESCRIPTORS = new Set(['large', 'small', 'medium', 'big', 'little', 'ripe', 'fresh', 'sliced', 'chopped', 'diced', 'half',
  'hot', 'warm', 'cold', 'homemade', 'piece', 'pieces', 'slices', 'cup', 'cups', 'bowl', 'bowls', 'serving', 'portion', 'plate', 'some', 'salted']);
const words = (s) => normalize(String(s).replace(/_/g, ' ')).split(' ').filter((w) => w && !GENERIC.has(w));
const has = (set, w) => set.has(w) || set.has(w.replace(/s$/, '')) || set.has(`${w}s`);

/**
 * Which reference row, if any, an item may use. The model's chosen key is
 * accepted only when EVERY meaningful word of the item's name belongs to
 * that food (sizes and serving words aside), or the name is one of its exact
 * aliases. A shared word alone is not enough: "jollof rice" or "rice with
 * chicken" must not borrow plain rice, and "grilled zucchini" never ground
 * beef. Returns { food, rejected } where `rejected` names the key that was
 * refused and the words that made it a different dish, for disclosure.
 */
export function matchFood(match, name) {
  const exact = byName.get(normalize(name)) || null;
  const keyed = byKey.get(match);
  if (!keyed) return { food: exact, rejected: null };
  if (keyed.names.includes(normalize(name))) return { food: keyed, rejected: null };
  const nameWords = words(name).filter((w) => !DESCRIPTORS.has(w));
  // Pure fats and sweeteners match only by their exact name, so "butter
  // chicken" or "salad with oil" can never be computed as butter or oil.
  if (!keyed.exactNameOnly) {
    const foodWords = new Set([keyed.key, keyed.label, ...keyed.names].flatMap(words));
    const extra = nameWords.filter((w) => !has(foodWords, w));
    if (nameWords.length && !extra.length) return { food: keyed, rejected: null };
    if (exact) return { food: exact, rejected: null };
    return { food: null, rejected: { key: keyed.key, label: keyed.label, extra } };
  }
  return { food: exact, rejected: exact ? null : { key: keyed.key, label: keyed.label, extra: nameWords } };
}

export function findFood(match, name) {
  return matchFood(match, name).food;
}

// Preparation words that change energy a lot (coating, frying fat, sugar,
// creamy or fatty sauces). If an item's name has one that the reference food
// does not, the plain reference must not stand in for it.
export const PREPARED = new Set([
  'breaded', 'battered', 'crumbed', 'coated', 'crusted', 'crispy', 'fried', 'deep', 'tempura', 'katsu',
  'nugget', 'nuggets', 'stuffed', 'glazed', 'candied', 'honey', 'syrup', 'sugar', 'sugared', 'sweetened',
  'chocolate', 'caramel', 'cream', 'creamy', 'buttered', 'butter', 'cheese', 'cheesy', 'gravy', 'sauce',
  'curry', 'stew', 'fritter', 'fritters', 'pesto', 'parmesan', 'parmigiana', 'teriyaki', 'bbq', 'barbecue',
  'mayo', 'mayonnaise', 'dressing', 'oil', 'oily',
]);

export function preparationConflict(food, name) {
  const foodWords = new Set([food.key, food.label, ...food.names].flatMap((t) => normalize(String(t).replace(/_/g, ' ')).split(' ')));
  const conflicts = normalize(String(name).replace(/_/g, ' ')).split(' ').filter((w) => PREPARED.has(w) && !foodWords.has(w));
  return conflicts.length ? conflicts : null;
}
