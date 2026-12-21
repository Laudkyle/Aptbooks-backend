// Fictional Ghanaian-style master data for the demo organization.
// All names, phone numbers and TINs are made up.

const customers = [
  ["Accra Mall Retail Ltd", "Accra"], ["Kumasi Central Traders", "Kumasi"], ["Takoradi Harbour Supplies", "Takoradi"],
  ["Tema Industrial Services", "Tema"], ["Osu Fresh Mart", "Accra"], ["Adom Pharmacy Ltd", "Accra"],
  ["Sika Hardware Enterprise", "Kasoa"], ["Nyame Dua Construction", "Kumasi"], ["Akwaaba Hotels Ltd", "Cape Coast"],
  ["Ho Municipal Assembly", "Ho"], ["Tamale Agro Processing", "Tamale"], ["Bolga Shea Cooperative", "Bolgatanga"],
  ["East Legon Medical Centre", "Accra"], ["Spintex Auto Parts", "Accra"], ["Koforidua Teachers Credit Union", "Koforidua"],
  ["Sunyani Poultry Farms", "Sunyani"], ["Labadi Beach Resort", "Accra"], ["Achimota School PTA", "Accra"],
  ["Ashaiman Wholesale Depot", "Ashaiman"], ["Madina Market Women Assoc.", "Accra"], ["Ridge Hospital Canteen", "Accra"],
  ["Obuasi Mining Contractors", "Obuasi"], ["Winneba Fish Processors", "Winneba"], ["Aflao Border Logistics", "Aflao"],
  ["Techiman Grains Ltd", "Techiman"], ["Dansoman Bakery", "Accra"], ["Cantonments Embassy Services", "Accra"],
  ["KNUST Students Union Shop", "Kumasi"], ["Nkawkaw Timber Works", "Nkawkaw"], ["Abeka Lapaz Electricals", "Accra"],
  ["Weija Water Company", "Accra"], ["Kaneshie Textiles Ltd", "Accra"], ["Airport City Offices Ltd", "Accra"],
  ["Ejisu Cocoa Buyers", "Ejisu"], ["Keta Salt Producers", "Keta"], ["Volta River Fisheries", "Akosombo"],
  ["Prampram Estate Developers", "Prampram"], ["Asokwa Furniture Makers", "Kumasi"], ["Nima Community Clinic", "Accra"],
  ["Adenta Supermarket", "Accra"], ["Walk-in Cash Customer", "Accra"],
];

const vendors = [
  ["Electricity Company of Ghana", "utilities"], ["Ghana Water Ltd", "utilities"], ["MTN Ghana", "telecom"],
  ["Vodafone Ghana (Telecel)", "telecom"], ["GOIL Fuel Station Ridge", "fuel"], ["Star Oil Ltd", "fuel"],
  ["Melcom Wholesale", "supplies"], ["Kingdom Books & Stationery", "supplies"], ["Unilever Ghana Distributors", "stock"],
  ["Nestle Ghana Ltd", "stock"], ["Fan Milk Distributors", "stock"], ["Kasapreko Company Ltd", "stock"],
  ["Ghana Cocoa Processing Co", "stock"], ["Interplast Ghana Ltd", "stock"], ["B5 Plus Steel Ltd", "stock"],
  ["Enterprise Insurance Co", "insurance"], ["SIC Insurance PLC", "insurance"], ["Kpakpo & Partners Chartered Accountants", "professional"],
  ["Bentsi-Enchill Legal Associates", "professional"], ["Securicor Guards Ghana", "security"], ["Zoomlion Waste Services", "cleaning"],
  ["Toyota Ghana Service Centre", "repairs"], ["Joy FM Advertising", "marketing"], ["Graphic Communications Group", "marketing"],
  ["East Airport Properties (Landlord)", "rent"], ["Compu-Ghana IT Solutions", "it"], ["DHL Ghana", "logistics"],
];

// Products sold (inventory items) with cost and selling price in GHS.
const products = [
  ["RICE-25", "Royal Aroma Rice 25kg", 420, 520], ["OIL-5L", "Frytol Cooking Oil 5L", 115, 145],
  ["MILO-400", "Milo Tin 400g", 38, 52], ["SUGAR-50", "Sugar 50kg Bag", 610, 720],
  ["CEM-50", "Ghacem Cement 50kg", 82, 98], ["IRON-12", "Iron Rod 12mm", 95, 118],
  ["SOAP-CTN", "Key Soap (carton)", 160, 205], ["WATER-SAT", "Sachet Water Bag (30)", 7, 10],
  ["TOMA-CTN", "Gino Tomato Paste (carton)", 210, 260], ["MILK-CTN", "Ideal Milk (carton)", 280, 340],
  ["NOODLE-CTN", "Indomie Noodles (carton)", 135, 168], ["PAINT-20", "Dulux Emulsion 20L", 590, 720],
  ["ROOF-SHT", "Aluminium Roofing Sheet", 135, 165], ["FLOUR-50", "Flour 50kg Bag", 520, 615],
  ["TISSUE-PK", "Tissue Paper (pack of 10)", 38, 50], ["DRINK-CTN", "Malt Drink (crate)", 145, 180],
];

const services = [
  ["Delivery and haulage services", 150, 2500], ["Installation and setup", 300, 4000],
  ["Consulting and advisory services", 800, 12000], ["Maintenance contract (monthly)", 600, 5000],
  ["Equipment rental", 250, 3500], ["Training workshop", 900, 9000],
];

// Expense types for bills: [vendorCategory, description, accountCode, min, max, taxed?]
const expenseTypes = {
  utilities: [["ECG prepaid electricity", "5410", 800, 6500, false], ["Water bill", "5410", 150, 900, false]],
  telecom: [["Internet broadband subscription", "5430", 450, 1800, true], ["Corporate airtime and data", "5430", 200, 1500, true]],
  fuel: [["Fuel for delivery vans", "5420", 600, 4800, false], ["Generator diesel", "5420", 900, 5200, false]],
  supplies: [["Office stationery", "5450", 150, 2200, true], ["Printer toner and paper", "5450", 400, 2800, true]],
  stock: [["Stock purchase", "1200", 5000, 42000, true]],
  insurance: [["Motor insurance premium", "5490", 1500, 9000, false], ["Fire and burglary cover", "5490", 2000, 12000, false]],
  professional: [["Audit and accounting fees", "5480", 5000, 25000, true], ["Legal retainer", "5480", 3000, 15000, true]],
  security: [["Security guard services", "5510", 3500, 7500, true]],
  cleaning: [["Waste collection and cleaning", "5520", 400, 1800, true]],
  repairs: [["Vehicle servicing and repairs", "5460", 800, 7500, true]],
  marketing: [["Radio advertising slots", "5470", 2000, 15000, true], ["Newspaper adverts", "5470", 900, 6000, true]],
  rent: [["Office and warehouse rent", "5400", 18000, 18000, false]],
  it: [["Software licences and IT support", "5480", 1200, 8000, true]],
  logistics: [["Courier and freight", "5420", 150, 2500, true]],
};

const firstNames = ["Kwame", "Ama", "Kofi", "Akosua", "Yaw", "Abena", "Kwabena", "Adwoa", "Kojo", "Efua", "Kwaku", "Afua", "Fiifi", "Esi", "Nana", "Akua", "Selorm", "Dzifa", "Ibrahim", "Fatima", "Mohammed", "Zainab", "Edem", "Mawuli", "Naa", "Nii", "Dede", "Elikem", "Yayra", "Baba"];
const lastNames = ["Mensah", "Owusu", "Boateng", "Asante", "Osei", "Agyeman", "Appiah", "Darko", "Addo", "Quartey", "Tetteh", "Ansah", "Amoah", "Nkrumah", "Badu", "Sarpong", "Opoku", "Frimpong", "Annan", "Lamptey", "Kuffour", "Dogbe", "Alhassan", "Abdulai", "Yeboah", "Ofori", "Antwi", "Gyamfi", "Acquah", "Sowah"];

function phone(i) { return `0${["24", "54", "55", "20", "50", "27", "26"][i % 7]}${String(1000000 + ((i * 7919) % 8999999)).slice(0, 7)}`; }
function tin(i) { return `C00${String(10000000 + i * 37171).slice(0, 8)}`; }

module.exports = { customers, vendors, products, services, expenseTypes, firstNames, lastNames, phone, tin };
