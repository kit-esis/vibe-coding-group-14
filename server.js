const express = require("express");
const fs = require("fs/promises");
const path = require("path");
const { randomUUID } = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "app-data.json");

const CATEGORIES = [
  { id: "sehenswuerdigkeit", name: "Sehenswürdigkeit", color: "#e58a24", icon: "★" },
  { id: "park", name: "Park", color: "#2f914f", icon: "🌳" },
  { id: "restaurant", name: "Restaurant", color: "#d94b43", icon: "🍴" },
  { id: "cafe", name: "Café", color: "#94613b", icon: "☕" },
  { id: "kultur", name: "Kultur", color: "#8655b5", icon: "🎭" },
  { id: "bildung", name: "Bildung", color: "#3978bd", icon: "🎓" }
];

app.set("view engine", "ejs");
app.use(express.json({ limit: "100kb" }));

async function ensureDataFile() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    await fs.access(DATA_FILE);
  } catch {
    await fs.writeFile(DATA_FILE, JSON.stringify({ categories: CATEGORIES, pois: [], tours: [] }, null, 2), "utf8");
  }
}

async function readData() {
  await ensureDataFile();
  const content = await fs.readFile(DATA_FILE, "utf8");
  const data = JSON.parse(content);
  if (!Array.isArray(data.pois)) data.pois = [];
  let changed = false;
  if (!Array.isArray(data.tours)) { data.tours = []; changed = true; }
  data.pois = data.pois.map((poi) => {
    if (!poi.categoryId || !CATEGORIES.some((category) => category.id === poi.categoryId)) {
      changed = true;
      return { ...poi, categoryId: "sehenswuerdigkeit" };
    }
    return poi;
  });
  if (!Array.isArray(data.categories)) {
    data.categories = CATEGORIES;
    changed = true;
  }
  if (changed) await writeData(data);
  return data;
}

async function writeData(data) {
  await ensureDataFile();
  const temporaryFile = DATA_FILE + ".tmp";
  await fs.writeFile(temporaryFile, JSON.stringify(data, null, 2), "utf8");
  await fs.rename(temporaryFile, DATA_FILE);
}

function validatePoi(body) {
  const title = typeof body.title === "string" ? body.title.trim() : "";
  const description = typeof body.description === "string" ? body.description.trim() : "";
  const address = typeof body.address === "string" ? body.address.trim() : "";
  const author = typeof body.author === "string" ? body.author.trim() : "";
  const categoryId = typeof body.categoryId === "string" ? body.categoryId : "sehenswuerdigkeit";
  const lat = Number(body.lat);
  const lng = Number(body.lng);

  if (!title || !description || !address || !author) {
    return { error: "Bitte fülle Titel, Beschreibung, Adresse und Autor:in aus." };
  }
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 ||
      !Number.isFinite(lng) || lng < -180 || lng > 180) {
    return { error: "Die ausgewählte Kartenposition ist ungültig." };
  }
  if (!CATEGORIES.some((category) => category.id === categoryId)) {
    return { error: "Bitte wähle eine gültige Kategorie aus." };
  }
  return { poi: { title, description, address, author, lat, lng, categoryId } };
}

app.get("/", (req, res) => {
  res.render("index", { title: "Stadtapp" });
});

app.get("/api/categories", (req, res) => {
  res.json(CATEGORIES);
});

app.get("/api/pois", async (req, res, next) => {
  try {
    const data = await readData();
    res.json(data.pois);
  } catch (error) {
    next(error);
  }
});

app.post("/api/pois", async (req, res, next) => {
  try {
    const validated = validatePoi(req.body);
    if (validated.error) return res.status(400).json({ error: validated.error });

    const data = await readData();
    const poi = { id: randomUUID(), ...validated.poi };
    data.pois.push(poi);
    await writeData(data);
    res.status(201).json(poi);
  } catch (error) {
    next(error);
  }
});

app.put("/api/pois/:id", async (req, res, next) => {
  try {
    const validated = validatePoi(req.body);
    if (validated.error) return res.status(400).json({ error: validated.error });

    const data = await readData();
    const index = data.pois.findIndex((poi) => poi.id === req.params.id);
    if (index === -1) return res.status(404).json({ error: "POI nicht gefunden." });

    data.pois[index] = { id: req.params.id, ...validated.poi };
    await writeData(data);
    res.json(data.pois[index]);
  } catch (error) {
    next(error);
  }
});

app.delete("/api/pois/:id", async (req, res, next) => {
  try {
    const data = await readData();
    const remainingPois = data.pois.filter((poi) => poi.id !== req.params.id);
    if (remainingPois.length === data.pois.length) {
      return res.status(404).json({ error: "POI nicht gefunden." });
    }
    data.pois = remainingPois;
    data.tours = (data.tours || []).map((tour) => ({ ...tour, poiIds: (tour.poiIds || []).filter((id) => id !== req.params.id) })).filter((tour) => tour.poiIds.length >= 2);
    await writeData(data);
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});


function validateTour(body, pois) {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const mode = typeof body.mode === "string" ? body.mode : "foot";
  const poiIds = Array.isArray(body.poiIds) ? [...new Set(body.poiIds.filter((id) => typeof id === "string"))] : [];
  if (!name) return { error: "Bitte gib der Tour einen Namen." };
  if (!["foot", "bike", "car"].includes(mode)) return { error: "Bitte wähle eine gültige Fortbewegungsart." };
  if (poiIds.length < 2) return { error: "Eine Tour benötigt mindestens zwei unterschiedliche POIs." };
  if (poiIds.some((id) => !pois.some((poi) => poi.id === id))) return { error: "Mindestens ein ausgewählter POI existiert nicht mehr." };
  return { tour: { name, mode, poiIds } };
}
app.get("/api/tours", async (req, res, next) => {
  try { const data = await readData(); res.json(data.tours || []); }
  catch (error) { next(error); }
});
app.post("/api/tours", async (req, res, next) => {
  try {
    const data = await readData();
    const validated = validateTour(req.body, data.pois);
    if (validated.error) return res.status(400).json({ error: validated.error });
    const tour = { id: randomUUID(), ...validated.tour };
    data.tours.push(tour);
    await writeData(data);
    res.status(201).json(tour);
  } catch (error) { next(error); }
});
app.put("/api/tours/:id", async (req, res, next) => {
  try {
    const data = await readData();
    const index = data.tours.findIndex((tour) => tour.id === req.params.id);
    if (index === -1) return res.status(404).json({ error: "Tour nicht gefunden." });
    const validated = validateTour(req.body, data.pois);
    if (validated.error) return res.status(400).json({ error: validated.error });
    data.tours[index] = { id: req.params.id, ...validated.tour };
    await writeData(data);
    res.json(data.tours[index]);
  } catch (error) { next(error); }
});
app.delete("/api/tours/:id", async (req, res, next) => {
  try {
    const data = await readData();
    const remaining = data.tours.filter((tour) => tour.id !== req.params.id);
    if (remaining.length === data.tours.length) return res.status(404).json({ error: "Tour nicht gefunden." });
    data.tours = remaining;
    await writeData(data);
    res.json({ success: true });
  } catch (error) { next(error); }
});

app.use((error, req, res, next) => {
  console.error(error);
  if (req.path.startsWith("/api/")) {
    return res.status(500).json({ error: "Ein Serverfehler ist aufgetreten." });
  }
  res.status(500).send("Ein Serverfehler ist aufgetreten.");
});

ensureDataFile()
  .then(() => {
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Server läuft auf Port ${PORT}`);
    });
  })
  .catch((error) => {
    console.error("Die Datendatei konnte nicht vorbereitet werden:", error);
    process.exit(1);
  });
