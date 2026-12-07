// Max Rubner-Institut (2025), BLS 4.0, CC BY 4.0. Название переведено, значения приведены на 100 г.
export const FOOD_REFERENCES = [
  {
    id: 'ref-bls-v614182',
    name: 'Сердечки куриные жареные без масла',
    category: 'Мясо и птица',
    iconKey: 'poultry',
    kcalPer100: 270,
    proteinPer100: 27.89,
    fatPer100: 17.66,
    carbsPer100: 0,
    fiberPer100: 0,
    defaultGrams: 100,
    portions: [{ label: '100 г', grams: 100 }],
    synonyms: ['сердечки куриные жареные', 'жареные куриные сердечки', 'куриные сердечки жареные'],
    source: 'reference',
    nutritionReference: {
      label: 'Max Rubner-Institut · BLS 4.0, V614182',
      url: 'https://blsdb.de/food?foodId=41994&token=JBK6-X5SX-PCQJ-52QH-6UXH-53FQ-LBYC-U45I',
    },
  },
]

export function getFoodReference(id) {
  return FOOD_REFERENCES.find((food) => food.id === id)
}
