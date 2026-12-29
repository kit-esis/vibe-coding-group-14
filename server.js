require("dotenv").config();

const express = require("express");
const fs = require("fs/promises");
const path = require("path");
const os = require("os");
const { randomUUID } = require("crypto");
const sherpaOnnx = require("sherpa-onnx-node");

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

// Offenburg-Grenze aus OpenStreetMap (Nominatim); wird pro Serverlauf einmal geladen.
let offenburgBoundaryPromise = null;
async function getOffenburgBoundary() {
  if (!offenburgBoundaryPromise) {
    offenburgBoundaryPromise = (async () => {
      const params = new URLSearchParams({
        q: "Offenburg, Baden-Württemberg, Deutschland",
        format: "jsonv2",
        polygon_geojson: "1",
        limit: "1"
      });
      const response = await fetch("https://nominatim.openstreetmap.org/search?" + params, {
        headers: { "User-Agent": "Offenburg-StadtApp/1.0 (KIT student project)", "Accept-Language": "de" }
      });
      if (!response.ok) throw new Error("Die Stadtgrenze konnte nicht geladen werden.");
      const results = await response.json();
      const geometry = results[0]?.geojson;
      if (!geometry || !["Polygon", "MultiPolygon"].includes(geometry.type)) {
        throw new Error("Für Offenburg wurde keine verwendbare Stadtgrenze gefunden.");
      }
      return geometry;
    })().catch((error) => {
      offenburgBoundaryPromise = null;
      throw error;
    });
  }
  return offenburgBoundaryPromise;
}

function pointInRing(point, ring) {
  const [x, y] = point;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    const intersects = ((yi > y) !== (yj > y)) &&
      (x < (xj - xi) * (y - yi) / ((yj - yi) || Number.EPSILON) + xi);
    if (intersects) inside = !inside;
  }
  return inside;
}

function pointInPolygon(point, polygon) {
  if (!polygon.length || !pointInRing(point, polygon[0])) return false;
  return !polygon.slice(1).some((hole) => pointInRing(point, hole));
}

function pointInBoundary(lng, lat, geometry) {
  const point = [lng, lat];
  if (geometry.type === "Polygon") return pointInPolygon(point, geometry.coordinates);
  if (geometry.type === "MultiPolygon") return geometry.coordinates.some((polygon) => pointInPolygon(point, polygon));
  return false;
}

async function isInsideOffenburg(lat, lng) {
  const boundary = await getOffenburgBoundary();
  return pointInBoundary(lng, lat, boundary);
}

let openDataCache = { expires: 0, elements: null };
async function getOffenburgOpenData() {
  if (openDataCache.elements && openDataCache.expires > Date.now()) return openDataCache.elements;
  // Offenburg über die administrative Stadtgrenze abfragen.
  // Für POIs genügt "out center"; nur Fahrradwege benötigen vollständige Geometrien.
  const query = '[out:json][timeout:60];area["name"="Offenburg"]["boundary"="administrative"]["admin_level"="8"]->.a;(node["amenity"~"toilets|drinking_water|charging_station|parking|bicycle_parking"](area.a);way["amenity"~"toilets|drinking_water|charging_station|parking|bicycle_parking"](area.a););out center;way["highway"="cycleway"](area.a);out geom;';
  // Unabhängige Instanzen; kumi und private.coffee sind derselbe Betreiber.
  const endpoints = [
    "https://ovp.dresel.systems/api/interpreter",
    "https://maps.vk.com/osm/tools/overpass/api/interpreter",
    "https://lz4.overpass-api.de/api/interpreter",
    "https://overpass-api.de/api/interpreter"
  ];
  let data = null, lastError = null;
  for (const endpoint of endpoints) {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8", "User-Agent": "Offenburg-StadtApp/1.0 (KIT student project)" },
        body: "data=" + encodeURIComponent(query),
        signal: AbortSignal.timeout(65000)
      });
      if (!response.ok) {
        const errorBody = (await response.text()).slice(0, 500);
        throw new Error("OpenStreetMap-Server antwortet mit HTTP " + response.status + ": " + errorBody);
      }
      const responseBody = await response.text();
      let result;
      try {
        result = JSON.parse(responseBody);
      } catch {
        const detail = responseBody.replace(/<[^>]*>/g, " ").replace(/\\s+/g, " ").trim().slice(0, 500);
        throw new Error("Overpass lieferte kein JSON (HTTP " + response.status + "): " + (detail || "leere Antwort"));
      }
      if (!Array.isArray(result.elements)) throw new Error("Die Geodaten haben ein unerwartetes Format: " + JSON.stringify(result).slice(0, 300));
      data = result;
      break;
    } catch (error) {
      lastError = error;
      console.warn("Overpass-Endpunkt nicht erreichbar:", endpoint, error);
    }
  }
  if (!data) throw lastError || new Error("Die offenen Geodaten sind momentan nicht erreichbar.");
  openDataCache = { elements: Array.isArray(data.elements) ? data.elements : [], expires: Date.now() + 15 * 60 * 1000 };
  return openDataCache.elements;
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

app.get("/api/city-boundary", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.json(await getOffenburgBoundary());
  } catch (error) {
    console.error("Stadtgrenze:", error);
    res.status(503).json({ error: "Die Stadtgrenze von Offenburg konnte gerade nicht geladen werden." });
  }
});

app.get("/api/open-data", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json(await getOffenburgOpenData());
  } catch (error) {
    console.error("Offene Geodaten:", error);
    res.status(503).json({ error: "Die offenen Geodaten sind gerade nicht verfügbar. Bitte versuche es später erneut." });
  }
});


const OFFENBURG_EVENTS_URL = "https://www.offenburg.de/de/zu-gast-in-offenburg/veranstaltungen/veranstaltungssuche/4-wochen/";

function decodeHtmlEntities(value) {
  return String(value || "")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&uuml;/gi, "ü").replace(/&Uuml;/gi, "Ü")
    .replace(/&ouml;/gi, "ö").replace(/&Ouml;/gi, "Ö")
    .replace(/&auml;/gi, "ä").replace(/&Auml;/gi, "Ä")
    .replace(/&szlig;/gi, "ß")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)));
}

function cleanEventHtml(value) {
  return decodeHtmlEntities(String(value || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, " · ")
    .replace(/<[^>]+>/g, " "))
    .replace(/[\t\r\n]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

let eventsCache = { expires: 0, events: null };
async function getOffenburgEvents() {
  if (eventsCache.events && eventsCache.expires > Date.now()) return eventsCache.events;
  const response = await fetch(OFFENBURG_EVENTS_URL, {
    headers: { "User-Agent": "Offenburg-StadtApp/1.0 (KIT student project)", "Accept-Language": "de" },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error("Der Veranstaltungskalender antwortet momentan nicht (HTTP " + response.status + ").");
  const html = await response.text();
  const headingPattern = /<h[2-4][^>]*>\s*<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>\s*<\/h[2-4]>/gi;
  const matches = [...html.matchAll(headingPattern)];
  const events = [];
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const rawHref = match[1];
    const title = cleanEventHtml(match[2]);
    if (!title || title.length > 180) continue;
    let url;
    try { url = new URL(rawHref, OFFENBURG_EVENTS_URL); } catch { continue; }
    if (url.hostname !== "www.offenburg.de" && url.hostname !== "offenburg.de") continue;
    const before = html.slice(Math.max(0, match.index - 900), match.index);
    const afterStart = match.index + match[0].length;
    const afterEnd = i + 1 < matches.length ? matches[i + 1].index : Math.min(html.length, afterStart + 1800);
    const beforeText = cleanEventHtml(before).slice(-450);
    const afterText = cleanEventHtml(html.slice(afterStart, afterEnd));
    const dateMatch = beforeText.match(/(?:Mo|Di|Mi|Do|Fr|Sa|So)\.?\s*\d{1,2}\.\s*\d{1,2}\.\s*\d{4}[^|·]{0,100}|\d{1,2}\.\s*\d{1,2}\.\s*\d{4}[^|·]{0,100}|Jeden\s+[^|·]{0,120}/i);
    const date = dateMatch ? dateMatch[0].trim() : "";
    if (!date) continue;
    const locationMatch = beforeText.match(/\|\s*([^|]{3,160})$/);
    const location = locationMatch ? locationMatch[1].trim() : "";
    const description = afterText.replace(/^(?:\s*·\s*)+/, "").slice(0, 360);
    events.push({ title, date, location, description, url: url.href });
  }
  if (!events.length) throw new Error("Die Veranstaltungsseite wurde erreicht, aber ihre Einträge konnten nicht zuverlässig gelesen werden.");
  eventsCache = { events, expires: Date.now() + 10 * 60 * 1000 };
  return events;
}

app.get("/api/events", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json({ events: await getOffenburgEvents(), source: OFFENBURG_EVENTS_URL });
  } catch (error) {
    console.error("Offenburger Veranstaltungskalender:", error);
    res.status(503).json({
      error: "Der Veranstaltungskalender ist gerade nicht verfügbar. Du kannst die aktuellen Termine direkt auf der offiziellen Stadtseite ansehen.",
      source: OFFENBURG_EVENTS_URL
    });
  }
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
    try {
      if (!(await isInsideOffenburg(validated.poi.lat, validated.poi.lng))) {
        return res.status(400).json({ error: "POIs dürfen nur innerhalb der Stadtgrenzen von Offenburg angelegt werden." });
      }
    } catch (error) {
      console.error("POI-Grenzprüfung:", error);
      return res.status(503).json({ error: "Die Stadtgrenze konnte nicht geprüft werden. Bitte versuche es später erneut." });
    }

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
    try {
      if (!(await isInsideOffenburg(validated.poi.lat, validated.poi.lng))) {
        return res.status(400).json({ error: "POIs dürfen nur innerhalb der Stadtgrenzen von Offenburg angelegt werden." });
      }
    } catch (error) {
      console.error("POI-Grenzprüfung:", error);
      return res.status(503).json({ error: "Die Stadtgrenze konnte nicht geprüft werden. Bitte versuche es später erneut." });
    }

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


app.post("/api/poi-story", async (req, res) => {
  const apiKey = process.env.KI_API_KEY;
  if (!apiKey) {
    return res.status(503).json({ error: "Der KI-Reiseführer ist noch nicht eingerichtet. Bitte hinterlege den GitHub-Secret KI_API_KEY und starte den Server erneut." });
  }

  const body = req.body || {};
  const title = typeof body.title === "string" ? body.title.trim().slice(0, 100) : "";
  const description = typeof body.description === "string" ? body.description.trim().slice(0, 1000) : "";
  const category = typeof body.category === "string" ? body.category.trim().slice(0, 80) : "";
  const address = typeof body.address === "string" ? body.address.trim().slice(0, 250) : "";
  const city = "Offenburg";

  if (!title || !description || !category || !address) {
    return res.status(400).json({ error: "Für die Geschichte fehlen POI-Informationen. Bitte prüfe Titel, Beschreibung, Kategorie und Adresse." });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90000);
  try {
    const upstream = await fetch("https://ki-toolbox.scc.kit.edu/api/v1/chat/completions", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Authorization": "Bearer " + apiKey,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: "kit.glm-5.3-flash",
        stream: true,
        temperature: 0.75,
        max_tokens: 300,
        messages: [
          {
            role: "system",
            content: "Du bist eine unterhaltsame, freundliche Stadtführerin für Offenburg. Erzähle auf Deutsch eine kurze, lebendige Geschichte mit etwa 100 bis 140 Wörtern über den genannten Ort. Nutze Titel, Beschreibung, Kategorie, Adresse und Stadt als Grundlage. Erfinde keine überprüfbaren historischen Fakten, Jahreszahlen oder Ereignisse, die nicht in den Angaben stehen. Du darfst eine kleine atmosphärische Szene oder eine charmante Vorstellung einbauen, aber kennzeichne sie als erzählerische Ausschmückung. Beginne direkt mit der Geschichte."
          },
          {
            role: "user",
            content: "Erzähle eine kurze Geschichte über diesen POI:\nTitel: " + title +
              "\nBeschreibung: " + description +
              "\nKategorie: " + category +
              "\nAdresse: " + address +
              "\nStadt: " + city
          }
        ]
      })
    });

    if (!upstream.ok) {
      const details = await upstream.text().catch(() => "");
      console.error("KI-Toolbox antwortete mit Status", upstream.status, details.slice(0, 500));
      return res.status(502).json({ error: "Die KI konnte gerade keine Geschichte erstellen. Bitte versuche es später erneut." });
    }
    if (!upstream.body) {
      return res.status(502).json({ error: "Die KI hat leider keinen Text zurückgegeben. Bitte versuche es erneut." });
    }

    res.status(200);
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (typeof res.flushHeaders === "function") res.flushHeaders();

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finished = false;
    while (!finished) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") { finished = true; break; }
        try {
          const event = JSON.parse(payload);
          const content = event.choices?.[0]?.delta?.content;
          if (typeof content === "string" && content) res.write(content);
          else if (Array.isArray(content)) {
            for (const part of content) if (part.type === "text" && part.text) res.write(part.text);
          }
        } catch (error) {
          // Unvollständige oder nicht-textuelle Streaming-Ereignisse werden ignoriert.
        }
      }
    }
    if (!res.writableEnded) res.end();
  } catch (error) {
    console.error("Fehler beim KI-Reiseführer:", error);
    if (!res.headersSent) {
      res.status(502).json({ error: error.name === "AbortError"
        ? "Die KI-Anfrage hat zu lange gedauert. Bitte versuche es erneut."
        : "Der KI-Dienst ist momentan nicht erreichbar. Bitte versuche es später erneut." });
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    clearTimeout(timeout);
  }
});


// Erzeugt die Sprachausgabe serverseitig mit der deutschen Piper-Stimme Thorsten.
let offlineTts = null;
function getOfflineTts() {
  if (!offlineTts) {
    const modelDir = "/opt/tts-models/vits-piper-de_DE-thorsten-low";
    offlineTts = new sherpaOnnx.OfflineTts({
      model: {
        vits: {
          model: path.join(modelDir, "de_DE-thorsten-low.onnx"),
          tokens: path.join(modelDir, "tokens.txt"),
          dataDir: path.join(modelDir, "espeak-ng-data")
        },
        numThreads: 2,
        debug: false,
        provider: "cpu"
      },
      maxNumSentences: 1
    });
  }
  return offlineTts;
}

app.post("/api/poi-story-audio", async (req, res) => {
  const text = typeof req.body?.text === "string" ? req.body.text.trim().slice(0, 4000) : "";
  if (!text) return res.status(400).json({ error: "Es gibt noch keinen Text zum Vorlesen." });

  let temporaryDirectory;
  try {
    const tts = getOfflineTts();
    const audio = await tts.generateAsync({ text, sid: 0, speed: 1.0 });
    if (!audio?.samples?.length) throw new Error("Die Sprachausgabe hat keine Audiodaten erzeugt.");

    temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "stadtapp-tts-"));
    const audioPath = path.join(temporaryDirectory, "geschichte.wav");
    sherpaOnnx.writeWave(audioPath, { samples: audio.samples, sampleRate: audio.sampleRate });

    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(audioPath, async (error) => {
      if (temporaryDirectory) {
        await fs.rm(temporaryDirectory, { recursive: true, force: true }).catch(() => {});
        temporaryDirectory = null;
      }
      if (error && !res.headersSent) {
        res.status(500).json({ error: "Die Audiodatei konnte nicht übertragen werden. Bitte versuche es erneut." });
      }
    });
  } catch (error) {
    console.error("Fehler bei der KI-Sprachausgabe:", error);
    if (temporaryDirectory) await fs.rm(temporaryDirectory, { recursive: true, force: true }).catch(() => {});
    if (!res.headersSent) {
      res.status(500).json({ error: "Die Geschichte konnte gerade nicht vorgelesen werden. Bitte prüfe die Serverprotokolle und versuche es erneut." });
    }
  }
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
