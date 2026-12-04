/**
 * Cloudflare Worker — sincroniza catálogo ML → GitHub (data/productos.json)
 * y recibe los pedidos de la tienda directa.
 *
 * GET  /sync           — sincroniza y commitea vía GitHub API
 * POST /update-token   — guarda ML_ACCESS_TOKEN en KV (renovación)
 * POST /exchange-code  — intercambia code OAuth por access_token (admin)
 * GET  /auth-url       — URL de autorización ML para renovar token
 * GET  /health         — estado del servicio
 *
 * Las rutas /orders* viven en pedidos.js.
 * Las rutas /auth/* (cuenta), /cart, /pricing y /admin viven en clientes.js.
 */

import { rutearPedidos } from "./pedidos.js";
import { rutearClientes, usuarioDesdeRequest, resolverPreciosUsuario, registrarUltimaCompra } from "./clientes.js";
import bannerRecibido from "../images/correos/pedido-recibido.png";
import bannerConfirmado from "../images/correos/pedido-confirmado.png";
import bannerCamino from "../images/correos/pedido-en-camino.png";
import bannerSinStock from "../images/correos/sin-stock.png";

const BANNERS_CORREO = {
  "/images/correos/pedido-recibido.png": bannerRecibido,
  "/images/correos/pedido-confirmado.png": bannerConfirmado,
  "/images/correos/pedido-en-camino.png": bannerCamino,
  "/images/correos/sin-stock.png": bannerSinStock,
};

const API = "https://api.mercadolibre.com";
const KV_TOKEN_KEY = "ML_ACCESS_TOKEN";
const KV_REFRESH_KEY = "ML_REFRESH_TOKEN";
const KV_EXPIRES_KEY = "ML_TOKEN_EXPIRES_AT";
const KV_SYNC_IDS = "SYNC_ITEM_IDS";
const KV_SYNC_PRODUCTOS = "SYNC_PARTIAL_PRODUCTOS";
const KV_SYNC_META = "SYNC_META";

const ITEMS_PER_INVOCATION = 200;
const MULTI_ITEM_BATCH = 20;
const SEARCH_PAGE_SIZE = 100;

const CORS_HEADERS_BASE = {
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

/** Orígenes desde los que el checkout puede llamar al Worker. */
function origenPermitido(request) {
  const origin = request.headers.get("Origin") || "";
  const ok =
    origin === "https://andesautoparts.cl" ||
    origin === "https://www.andesautoparts.cl" ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return ok ? origin : "https://andesautoparts.cl";
}

function corsHeaders(request) {
  return {
    ...CORS_HEADERS_BASE,
    "Access-Control-Allow-Origin": origenPermitido(request),
    Vary: "Origin",
  };
}

function jsonResponse(data, status = 200, request = null) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...(request ? corsHeaders(request) : {
        ...CORS_HEADERS_BASE,
        "Access-Control-Allow-Origin": "https://andesautoparts.cl",
      }),
    },
  });
}

/** @deprecated alias — todas las respuestas JSON incluyen CORS */
function json(data, status = 200, request = null) {
  return jsonResponse(data, status, request);
}

function unauthorized(request = null) {
  return json(
    { ok: false, error: "UNAUTHORIZED", message: "Token de Worker inválido" },
    401,
    request
  );
}

function checkAuth(request, env) {
  const secret = (env.WORKER_SYNC_SECRET || "").trim();
  // Sin secreto configurado: denegar (nunca dejar rutas admin/sync abiertas).
  if (!secret) return false;
  const auth = request.headers.get("Authorization") || "";
  const token = (auth.startsWith("Bearer ") ? auth.slice(7) : auth).trim();
  return token.length > 0 && token === secret;
}

function toBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function buildMlAuthUrl(env) {
  const clientId = env.ML_CLIENT_ID || "2004412570250603";
  const redirectUri =
    env.ML_REDIRECT_URI ||
    "https://andesautoparts.cl/admin/renovar-token.html";
  // Sin scope en la URL. Pedirlo a mano hace que Mercado Libre muestre
  // "no podemos compartir" porque la app no está certificada y tiene
  // permisos de datos de la cuenta. El refresh sale si en el DevCenter
  // Publicación y sincronización tiene Acceso offline.
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
  });
  return `https://auth.mercadolibre.cl/authorization?${params.toString()}`;
}

function handleAuthUrl(env) {
  const authUrl = buildMlAuthUrl(env);
  return json({
    ok: true,
    auth_url: authUrl,
    client_id: env.ML_CLIENT_ID || "2004412570250603",
    redirect_uri:
      env.ML_REDIRECT_URI ||
      "https://andesautoparts.cl/admin/renovar-token.html",
    renew_script: "./renew-token-quick.sh",
    instructions: [
      "Abre auth_url con la cuenta dueña de la tienda (no un colaborador).",
      "El Redirect URI de la app en Mercado Libre tiene que ser exactamente el de redirect_uri.",
      "Al autorizar, el panel guarda access_token y refresh_token.",
      "El sync diario renueva el token solo. No hay que volver a entrar cada mañana.",
    ],
  });
}

async function getMlAccessToken(env) {
  if (env.TOKEN_KV) {
    const fromKv = await env.TOKEN_KV.get(KV_TOKEN_KEY);
    if (fromKv) return fromKv;
  }
  return env.ML_ACCESS_TOKEN || "";
}

async function setMlAccessToken(env, token) {
  if (!env.TOKEN_KV) {
    throw new Error("TOKEN_KV no configurado en el Worker");
  }
  await env.TOKEN_KV.put(KV_TOKEN_KEY, token);
  for (let attempt = 0; attempt < 5; attempt++) {
    const stored = await env.TOKEN_KV.get(KV_TOKEN_KEY);
    if (stored === token) return;
    await new Promise((r) => setTimeout(r, 80 * (attempt + 1)));
  }
  throw new Error("KV no confirmó el token guardado (ML_ACCESS_TOKEN)");
}

async function getMlRefreshToken(env) {
  if (env.TOKEN_KV) {
    const fromKv = await env.TOKEN_KV.get(KV_REFRESH_KEY);
    if (fromKv) return fromKv;
  }
  return (env.ML_REFRESH_TOKEN || "").trim();
}

async function setMlRefreshToken(env, token) {
  if (!env.TOKEN_KV) {
    throw new Error("TOKEN_KV no configurado en el Worker");
  }
  await env.TOKEN_KV.put(KV_REFRESH_KEY, token);
  for (let attempt = 0; attempt < 5; attempt++) {
    const stored = await env.TOKEN_KV.get(KV_REFRESH_KEY);
    if (stored === token) return;
    await new Promise((r) => setTimeout(r, 80 * (attempt + 1)));
  }
  throw new Error("KV no confirmó el refresh_token guardado");
}

async function saveMlTokenPair(env, tokenData) {
  if (tokenData.refresh_token) {
    await setMlRefreshToken(env, tokenData.refresh_token);
  }
  const expiresIn = Number(tokenData.expires_in) || 21600;
  if (env.TOKEN_KV) {
    const expiresAt = Date.now() + Math.max(120, expiresIn - 300) * 1000;
    await env.TOKEN_KV.put(KV_EXPIRES_KEY, String(expiresAt));
  }
  await setMlAccessToken(env, tokenData.access_token);
  return { refreshSaved: Boolean(tokenData.refresh_token) };
}

async function refreshMlAccessToken(env) {
  const refreshToken = await getMlRefreshToken(env);
  if (!refreshToken) {
    const err = new Error("TOKEN_EXPIRED");
    err.code = "TOKEN_EXPIRED";
    err.status = 401;
    err.details = "No hay refresh_token guardado";
    throw err;
  }
  const clientSecret = (env.ML_CLIENT_SECRET || "").trim();
  if (!clientSecret) {
    const err = new Error("ML_CLIENT_SECRET no configurado en el Worker");
    err.code = "MISSING_CLIENT_SECRET";
    throw err;
  }
  const tokenRes = await fetch(`${API}/oauth/token`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: env.ML_CLIENT_ID || "2004412570250603",
      client_secret: clientSecret,
      refresh_token: refreshToken,
    }),
  });
  let tokenData = {};
  try {
    tokenData = await tokenRes.json();
  } catch {
    tokenData = {};
  }
  if (!tokenRes.ok || !tokenData.access_token) {
    const err = new Error("TOKEN_EXPIRED");
    err.code = "TOKEN_EXPIRED";
    err.status = 401;
    err.details =
      tokenData.error_description ||
      tokenData.message ||
      tokenData.error ||
      "No se pudo renovar con refresh_token";
    throw err;
  }
  // El refresh_token de ML es de un solo uso: hay que guardar el nuevo.
  if (!tokenData.refresh_token && env.TOKEN_KV) {
    await env.TOKEN_KV.delete(KV_REFRESH_KEY);
  }
  await saveMlTokenPair(env, tokenData);
  return tokenData.access_token;
}

async function accessTokenForSync(env) {
  const access = await getMlAccessToken(env);
  const refresh = await getMlRefreshToken(env);
  if (!refresh) return access;
  let exp = 0;
  if (env.TOKEN_KV) {
    const raw = await env.TOKEN_KV.get(KV_EXPIRES_KEY);
    exp = raw ? parseInt(raw, 10) || 0 : 0;
  }
  if (!access || (exp && Date.now() >= exp)) {
    return refreshMlAccessToken(env);
  }
  return access;
}

function tokenExpiredBody(env, err) {
  return {
    ok: false,
    error: "TOKEN_EXPIRED",
    message:
      "El token de Mercado Libre venció y no se pudo renovar solo. Autoriza una vez en el panel; después el sync lo renueva cada día.",
    auth_url: buildMlAuthUrl(env),
    renew_page: "https://andesautoparts.cl/admin/renovar-token.html",
    details: err && err.details ? err.details : undefined,
  };
}

async function kvGetJson(env, key) {
  if (!env.TOKEN_KV) return null;
  const raw = await env.TOKEN_KV.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function kvSetJson(env, key, value) {
  if (!env.TOKEN_KV) throw new Error("TOKEN_KV no configurado en el Worker");
  await env.TOKEN_KV.put(key, JSON.stringify(value));
}

async function clearSyncState(env) {
  if (!env.TOKEN_KV) return;
  await Promise.all([
    env.TOKEN_KV.delete(KV_SYNC_IDS),
    env.TOKEN_KV.delete(KV_SYNC_PRODUCTOS),
    env.TOKEN_KV.delete(KV_SYNC_META),
  ]);
}

async function mlFetch(url, accessToken) {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (res.status === 401) {
    const err = new Error("TOKEN_EXPIRED");
    err.code = "TOKEN_EXPIRED";
    err.status = 401;
    err.details = data.message || data.error || "Unauthorized";
    throw err;
  }
  if (!res.ok) {
    const msg = data.message || data.error || res.statusText;
    let path = url;
    try {
      path = new URL(url).pathname + new URL(url).search;
    } catch {
      /* keep url */
    }
    throw new Error(`ML API ${res.status}: ${msg} (${path})`);
  }
  return data;
}

async function fetchSellerId(accessToken) {
  const me = await mlFetch(`${API}/users/me`, accessToken);
  if (!me.id) throw new Error("No se pudo obtener seller_id");
  return { sellerId: me.id, nickname: me.nickname || "" };
}

async function fetchAllActiveItemIds(sellerId, accessToken) {
  const ids = [];
  const limit = 100;
  let offset = 0;
  let total = Infinity;
  while (offset < total) {
    const data = await mlFetch(
      `${API}/users/${sellerId}/items/search?status=active&offset=${offset}&limit=${limit}`,
      accessToken
    );
    const batch = data.results || [];
    ids.push(...batch);
    total = data.paging?.total ?? ids.length;
    offset += limit;
    if (!batch.length) break;
  }
  return ids;
}

function itemFromBulkEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const status = entry.status_code ?? entry.code;
  if (status != null && Number(status) !== 200) return null;
  if (entry.body && typeof entry.body === "object") return entry.body;
  if (entry.id) return entry;
  return null;
}

async function fetchItemsIndividually(itemIds, accessToken) {
  const items = [];
  for (const id of itemIds) {
    const item = await mlFetch(`${API}/items/${encodeURIComponent(id)}`, accessToken);
    if (item && item.id) items.push(item);
  }
  return items;
}

async function fetchItemsMulti(itemIds, accessToken) {
  const items = [];
  for (let i = 0; i < itemIds.length; i += MULTI_ITEM_BATCH) {
    const chunk = itemIds.slice(i, i + MULTI_ITEM_BATCH);
    const idsParam = chunk.map(encodeURIComponent).join(",");
    const url = `${API}/items/bulk?ids=${idsParam}`;
    try {
      const data = await mlFetch(url, accessToken);
      const entries = Array.isArray(data)
        ? data
        : Array.isArray(data.items)
          ? data.items
          : Array.isArray(data.results)
            ? data.results
            : [];
      for (const entry of entries) {
        const item = itemFromBulkEntry(entry);
        if (item) items.push(item);
      }
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      if (!/403|deprecated|not found|404/i.test(msg)) throw err;
      const fallback = await fetchItemsIndividually(chunk, accessToken);
      items.push(...fallback);
    }
  }
  return items;
}

function extractSku(item) {
  const attrs = item.attributes || [];
  const skuAttr = attrs.find(
    (a) =>
      a.id === "SELLER_SKU" ||
      a.id === "SKU" ||
      (a.name && a.name.toLowerCase().includes("sku"))
  );
  if (skuAttr) {
    const val = String(
      skuAttr.value_name || skuAttr.values?.[0]?.name || skuAttr.value_id || ""
    ).trim();
    if (val) return val;
  }
  if (item.seller_custom_field) {
    return String(item.seller_custom_field).trim();
  }
  return "";
}

function esCrawlerDePreview(ua) {
  return /facebookexternalhit|Facebot|WhatsApp|Twitterbot|TelegramBot|LinkedInBot|Slackbot|Discordbot|Pinterest|Googlebot|Google-InspectionTool|bingbot|DuckDuckBot/i.test(
    ua || ""
  );
}

function escAttr(valor) {
  return String(valor == null ? "" : valor)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;");
}

function precioClp(valor) {
  const n = Math.round(Number(valor) || 0);
  if (!n) return "";
  return "$" + n.toLocaleString("es-CL");
}

function textoFichaPublica(producto) {
  const precio = precioClp(producto.precio);
  let texto =
    (producto.titulo || "Repuesto") +
    (precio ? " por " + precio : "") +
    ". Andes Auto Parts, San Miguel. Consulta stock por WhatsApp.";
  if (texto.length > 160) texto = texto.slice(0, 157) + "...";
  return texto;
}

function fotoCompartible(url) {
  const u = String(url || "");
  if (!/^https:\/\//i.test(u)) return "https://andesautoparts.cl/images/auth/login-side.png";
  return u.replace(/-O\.(webp|jpe?g|png)(\?.*)?$/i, "-F.$1$2");
}

function ponerMetaHtml(html, attr, clave, valor) {
  const tag = `<meta ${attr}="${clave}" content="${escAttr(valor)}" />`;
  const re = new RegExp(`<meta\\s+${attr}="${clave}"\\s+content="[^"]*"\\s*/?>`, "i");
  if (re.test(html)) return html.replace(re, tag);
  return html.replace("</head>", tag + "\n</head>");
}

async function vistaPreviaFicha(request) {
  if (request.method === "HEAD" || !esCrawlerDePreview(request.headers.get("User-Agent") || "")) {
    return fetch(request);
  }
  const url = new URL(request.url);
  const id = url.searchParams.get("id") || "";
  if (!id) return fetch(request);
  try {
    const [pagina, catalogo] = await Promise.all([
      fetch(request),
      fetch(new URL("/data/productos.json", url.origin).toString()),
    ]);
    if (!pagina.ok || !id || !catalogo.ok) return pagina.ok ? pagina : fetch(request);
    const productos = await catalogo.json();
    const producto = (Array.isArray(productos) ? productos : []).find((item) => item && item.id === id);
    if (!producto) return pagina;
    const titulo = (producto.titulo || "Repuesto") + " | Andes Auto Parts";
    const resumen = textoFichaPublica(producto);
    const imagen = fotoCompartible(producto.imagen);
    const urlFicha = `https://andesautoparts.cl/producto.html?id=${encodeURIComponent(id)}`;
    let html = await pagina.text();
    html = html.replace(/<title>[^<]*<\/title>/i, `<title>${escAttr(titulo)}</title>`);
    html = html.replace(
      /<link\s+rel="canonical"[^>]*>/i,
      `<link rel="canonical" id="product-canonical" href="${escAttr(urlFicha)}" />`
    );
    html = ponerMetaHtml(html, "name", "description", resumen);
    html = ponerMetaHtml(html, "property", "og:title", titulo);
    html = ponerMetaHtml(html, "property", "og:description", resumen);
    html = ponerMetaHtml(html, "property", "og:url", urlFicha);
    html = ponerMetaHtml(html, "property", "og:image", imagen);
    const headers = new Headers(pagina.headers);
    headers.delete("content-length");
    headers.set("content-type", "text/html; charset=utf-8");
    headers.set("cache-control", "public, max-age=600");
    return new Response(html, { status: pagina.status, headers });
  } catch (err) {
    return fetch(request);
  }
}

function mlHighResImageUrl(url) {
  if (!url) return "";
  return String(url)
    .replace(/-I\.(jpe?g|webp|png)/gi, "-O.$1")
    .replace(/^http:\/\//i, "https://");
}

function itemImage(item) {
  const pic = item.pictures && item.pictures[0];
  const raw =
    (pic && (pic.url || pic.secure_url)) || item.thumbnail || "";
  return mlHighResImageUrl(raw);
}

function mapItem(item) {
  return {
    id: item.id,
    sku: extractSku(item) || item.seller_sku || "",
    titulo: item.title || "",
    precio: Number(item.price) || 0,
    moneda: item.currency_id || "CLP",
    imagen: itemImage(item),
    link: item.permalink || "",
    categoria: item.category_id || "Sin categoría",
    stock: item.available_quantity != null ? item.available_quantity : 0,
    condicion: item.condition === "used" ? "used" : "new",
  };
}

async function initSyncState(accessToken, env) {
  const { sellerId, nickname } = await fetchSellerId(accessToken);
  const itemIds = await fetchAllActiveItemIds(sellerId, accessToken);
  await kvSetJson(env, KV_SYNC_IDS, itemIds);
  await kvSetJson(env, KV_SYNC_PRODUCTOS, []);
  await kvSetJson(env, KV_SYNC_META, {
    sellerId,
    nickname,
    total: itemIds.length,
    started_at: new Date().toISOString(),
  });
  return { itemIds, sellerId, nickname, total: itemIds.length };
}

async function processSyncBatch(accessToken, env, offset) {
  let itemIds = await kvGetJson(env, KV_SYNC_IDS);
  let meta = await kvGetJson(env, KV_SYNC_META);

  if (offset === 0 && (!itemIds || !itemIds.length)) {
    const init = await initSyncState(accessToken, env);
    itemIds = init.itemIds;
    meta = {
      sellerId: init.sellerId,
      nickname: init.nickname,
      total: init.total,
      started_at: new Date().toISOString(),
    };
  }

  if (!itemIds || !itemIds.length) {
    throw new Error(
      "Estado de sync no inicializado. Llama primero a /sync?offset=0"
    );
  }

  if (!meta) {
    meta = { total: itemIds.length };
  }

  const batchIds = itemIds.slice(offset, offset + ITEMS_PER_INVOCATION);
  const rawItems = await fetchItemsMulti(batchIds, accessToken);
  const mapped = rawItems.map(mapItem);
  const partial = (await kvGetJson(env, KV_SYNC_PRODUCTOS)) || [];
  partial.push(...mapped);
  await kvSetJson(env, KV_SYNC_PRODUCTOS, partial);

  const total = itemIds.length;
  const nextOffset = offset + ITEMS_PER_INVOCATION;
  const done = nextOffset >= total;

  return {
    productos: partial,
    meta,
    total,
    offset,
    processed: mapped.length,
    nextOffset,
    done,
  };
}

function githubAuthHeader(env) {
  const token = (env.GITHUB_TOKEN || "").trim();
  return token.startsWith("ghp_") || token.startsWith("github_pat_")
    ? `Bearer ${token}`
    : `token ${token}`;
}

async function githubGetFile(env, filePath) {
  const path = encodeURIComponent(filePath || env.GITHUB_FILE_PATH || "data/productos.json");
  const url =
    `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}` +
    `/contents/${path}?ref=${encodeURIComponent(env.GITHUB_BRANCH || "main")}`;
  const res = await fetch(url, {
    headers: {
      Authorization: githubAuthHeader(env),
      Accept: "application/vnd.github+json",
      "User-Agent": "andes-autoparts-ml-sync-worker",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`GitHub GET ${res.status}: ${err}`);
  }
  return res.json();
}

function construirSitemap(productos) {
  const urls = ["https://andesautoparts.cl/"];
  const vistos = new Set();
  for (const p of productos || []) {
    const id = String((p && p.id) || "").trim();
    if (!id || vistos.has(id)) continue;
    vistos.add(id);
    urls.push("https://andesautoparts.cl/producto.html?id=" + encodeURIComponent(id));
  }
  const lineas = urls
    .map((loc) => "  <url><loc>" + loc.replace(/&/g, "&amp;") + "</loc></url>")
    .join("\n");
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    lineas +
    "\n</urlset>\n"
  );
}

async function githubPutFile(env, filePath, content, message) {
  const existing = await githubGetFile(env, filePath);
  const body = {
    message,
    content: toBase64Utf8(content),
    branch: env.GITHUB_BRANCH || "main",
  };
  if (existing && existing.sha) body.sha = existing.sha;
  const url = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${encodeURIComponent(filePath)}`;
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: githubAuthHeader(env),
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "andes-autoparts-ml-sync-worker",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`GitHub PUT ${res.status}: ${err}`);
  }
  return res.json();
}

async function githubCommitCatalog(env, content, productos) {
  const filePath = env.GITHUB_FILE_PATH || "data/productos.json";
  const catalogo = await githubPutFile(
    env,
    filePath,
    content,
    "chore: actualizar catálogo desde Mercado Libre (Worker)"
  );
  const sitemap = await githubPutFile(
    env,
    "sitemap.xml",
    construirSitemap(productos),
    "chore: actualizar el mapa del sitio con el catálogo (Worker)"
  );
  return { catalogo, sitemap };
}

async function handleSync(request, env) {
  if (!env.GITHUB_TOKEN) {
    return json(
      {
        ok: false,
        error: "MISSING_GITHUB_TOKEN",
        message: "GITHUB_TOKEN no configurado en el Worker",
      },
      500
    );
  }

  let accessToken;
  try {
    accessToken = await accessTokenForSync(env);
  } catch (err) {
    if (err.code === "TOKEN_EXPIRED") {
      return json(tokenExpiredBody(env, err), 401);
    }
    return json(
      { ok: false, error: "SYNC_FAILED", message: err.message || String(err) },
      500
    );
  }
  if (!accessToken) {
    return json(
      {
        ok: false,
        error: "MISSING_TOKEN",
        message: "ML_ACCESS_TOKEN no configurado. Autoriza una vez en el panel admin.",
      },
      500
    );
  }

  const url = new URL(request.url);
  const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);

  try {
    if (offset === 0) {
      await clearSyncState(env);
    } else {
      const existingIds = await kvGetJson(env, KV_SYNC_IDS);
      if (!existingIds || !existingIds.length) {
        return json(
          {
            ok: false,
            error: "SYNC_NOT_INITIALIZED",
            message: "Debes iniciar con /sync?offset=0 antes de continuar",
          },
          400
        );
      }
    }

    let batch;
    try {
      batch = await processSyncBatch(accessToken, env, offset);
    } catch (err) {
      if (err.code !== "TOKEN_EXPIRED") throw err;
      accessToken = await refreshMlAccessToken(env);
      batch = await processSyncBatch(accessToken, env, offset);
    }

    if (!batch.done) {
      return json({
        ok: true,
        done: false,
        offset,
        next_offset: batch.nextOffset,
        total: batch.total,
        accumulated: batch.productos.length,
        processed_this_batch: batch.processed,
        batch_size: ITEMS_PER_INVOCATION,
        message: `Lote procesado. Llama a /sync?offset=${batch.nextOffset}`,
      });
    }

    const productos = [...batch.productos];
    productos.sort((a, b) => a.titulo.localeCompare(b.titulo, "es"));
    const fileContent = JSON.stringify(productos, null, 2) + "\n";
    const gh = await githubCommitCatalog(env, fileContent, productos);
    await clearSyncState(env);

    return json({
      ok: true,
      done: true,
      products: productos.length,
      total: batch.total,
      seller_id: batch.meta.sellerId,
      seller_nickname: batch.meta.nickname,
      github: {
        commit_sha: gh.catalogo && gh.catalogo.commit && gh.catalogo.commit.sha,
        content_sha: gh.catalogo && gh.catalogo.content && gh.catalogo.content.sha,
        sitemap_sha: gh.sitemap && gh.sitemap.commit && gh.sitemap.commit.sha,
      },
      synced_at: new Date().toISOString(),
    });
  } catch (err) {
    if (err.code === "TOKEN_EXPIRED") {
      return json(tokenExpiredBody(env, err), 401);
    }
    return json(
      {
        ok: false,
        error: "SYNC_FAILED",
        message: err.message || String(err),
      },
      500
    );
  }
}

async function handleExchangeCode(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "INVALID_JSON" }, 400);
  }

  const code = (body.code || "").trim();
  const redirectUri =
    (body.redirect_uri || "").trim() ||
    env.ML_REDIRECT_URI ||
    "https://andesautoparts.cl/admin/renovar-token.html";

  if (!code) {
    return json({ ok: false, error: "MISSING_CODE", message: "Falta code de autorización ML" }, 400);
  }

  const clientSecret = (env.ML_CLIENT_SECRET || "").trim();
  if (!clientSecret) {
    return json(
      {
        ok: false,
        error: "MISSING_CLIENT_SECRET",
        message: "ML_CLIENT_SECRET no configurado en el Worker",
      },
      500
    );
  }

  const tokenRes = await fetch(`${API}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: env.ML_CLIENT_ID || "2004412570250603",
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri,
    }),
  });

  let tokenData;
  try {
    tokenData = await tokenRes.json();
  } catch {
    return json({ ok: false, error: "INVALID_ML_RESPONSE" }, 502);
  }

  if (!tokenRes.ok || !tokenData.access_token) {
    return json(
      {
        ok: false,
        error: tokenData.error || "OAUTH_FAILED",
        message: tokenData.message || "No se pudo obtener access_token",
      },
      tokenRes.status >= 400 ? tokenRes.status : 400
    );
  }

  let saved;
  try {
    saved = await saveMlTokenPair(env, tokenData);
  } catch (err) {
    return json(
      {
        ok: false,
        error: "KV_WRITE_FAILED",
        message: err.message || String(err),
      },
      500
    );
  }

  return json({
    ok: true,
    expires_in: tokenData.expires_in || null,
    refresh_saved: saved.refreshSaved,
    kv_key: KV_TOKEN_KEY,
    kv_saved: true,
    message: saved.refreshSaved
      ? "Token guardado. El sync diario lo renueva solo."
      : "Token guardado, pero Mercado Libre no entregó refresh_token. Habrá que autorizar de nuevo cuando venza.",
  });
}

async function handleUpdateToken(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "INVALID_JSON" }, 400);
  }
  const token = (body.access_token || body.token || "").trim();
  const refreshToken = (body.refresh_token || "").trim();
  if (!token) {
    return json(
      {
        ok: false,
        error: "MISSING_TOKEN",
        message: 'Envía JSON: { "access_token": "APP_USR-..." }',
      },
      400
    );
  }

  try {
    await mlFetch(`${API}/users/me`, token);
  } catch (err) {
    if (err.code === "TOKEN_EXPIRED") {
      return json(
        { ok: false, error: "TOKEN_EXPIRED", message: "El token enviado ya expiró" },
        400
      );
    }
    return json(
      { ok: false, error: "INVALID_TOKEN", message: err.message || String(err) },
      400
    );
  }

  try {
    await saveMlTokenPair(env, {
      access_token: token,
      refresh_token: refreshToken || undefined,
      expires_in: body.expires_in,
    });
    return json({
      ok: true,
      message: refreshToken
        ? "Token y refresh_token guardados. El sync diario se renueva solo."
        : "ML_ACCESS_TOKEN guardado en KV",
      refresh_saved: Boolean(refreshToken),
      token_preview: token.slice(0, 24) + "...",
      updated_at: new Date().toISOString(),
    });
  } catch (err) {
    return json(
      {
        ok: false,
        error: "KV_WRITE_FAILED",
        message: err.message || String(err),
      },
      500
    );
  }
}

export default {
  async fetch(request, env, ctx) {
    const jsonReq = (data, status = 200) => jsonResponse(data, status, request);
    const unauthorizedReq = () => unauthorized(request);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    const bannerCorreo = BANNERS_CORREO[path];
    if (bannerCorreo && (request.method === "GET" || request.method === "HEAD")) {
      return new Response(request.method === "HEAD" ? null : bannerCorreo, {
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=604800",
        },
      });
    }

    if (
      (request.method === "GET" || request.method === "HEAD") &&
      (url.hostname === "andesautoparts.cl" || url.hostname === "www.andesautoparts.cl") &&
      path === "/producto.html"
    ) {
      return vistaPreviaFicha(request);
    }

    if (path === "/health" || (path === "/" && request.method === "GET")) {
      const hasToken = Boolean(await getMlAccessToken(env));
      const hasRefresh = Boolean(await getMlRefreshToken(env));
      return jsonReq({
        ok: true,
        service: "andes-autoparts-ml-sync",
        token_configured: hasToken,
        refresh_configured: hasRefresh,
        pedidos_configurados: Boolean((env.RESEND_API_KEY || "").trim()),
        clientes_db: Boolean(env.CLIENTES_DB),
        endpoints: [
          "GET /sync?offset=0 (paginado, máx 200 ítems por llamada)",
          "POST /update-token",
          "POST /exchange-code",
          "GET /auth-url",
          "GET /health",
          "POST /orders (público, desde el checkout)",
          "GET /orders/mios",
          "GET|POST /admin/pedidos",
          "GET|POST /orders/accion (confirmar o rechazar un pedido)",
          "GET /orders/lista (requiere WORKER_SYNC_SECRET)",
          "POST /auth/registro | /auth/login | /auth/logout | /auth/bootstrap",
          "POST /auth/olvide | /auth/restablecer",
          "GET|PATCH /auth/yo",
          "POST /analitica/evento",
          "GET /admin/analitica",
          "GET|PUT /cart | POST /cart/merge",
          "GET|PUT /favoritos | POST /favoritos/merge",
          "GET /opiniones | POST /opiniones | GET /opiniones/mias",
          "GET /admin/opiniones | POST /admin/opiniones/estado",
          "POST /pricing/resolver",
          "GET|POST|PATCH /admin/usuarios (+ precios especiales)",
        ],
      });
    }

    if (path === "/auth-url" && request.method === "GET") {
      return handleAuthUrl(env);
    }

    const respuestaClientes = await rutearClientes(path, request, env, {
      json: jsonReq,
      ctx,
    });
    if (respuestaClientes) return respuestaClientes;

    // Los pedidos se atienden antes del checkAuth general: POST /orders lo
    // llama el navegador del cliente, que no puede llevar el secreto. Cada
    // ruta de pedidos decide por su cuenta qué proteger.
    const respuestaPedidos = await rutearPedidos(path, request, env, {
      json: jsonReq,
      checkAuth,
      unauthorized: unauthorizedReq,
      usuarioDesdeRequest,
      resolverPreciosUsuario,
      registrarUltimaCompra,
    });
    if (respuestaPedidos) return respuestaPedidos;

    if (!checkAuth(request, env)) {
      return unauthorizedReq();
    }

    if (path === "/sync" && request.method === "GET") {
      return handleSync(request, env);
    }

    if (path === "/exchange-code" && request.method === "POST") {
      return handleExchangeCode(request, env);
    }

    if (path === "/update-token" && request.method === "POST") {
      return handleUpdateToken(request, env);
    }

    return jsonReq({ ok: false, error: "NOT_FOUND" }, 404);
  },
};
