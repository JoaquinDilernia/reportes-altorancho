import 'dotenv/config';

const BASE_URL   = 'https://api.tiendanube.com/v1';
const STORE_ID   = process.env.TN_STORE_ID;
const TOKEN      = process.env.TN_ACCESS_TOKEN;
const USER_AGENT = process.env.TN_USER_AGENT || 'AltoranchoReportes';

function parseNextLink(linkHeader) {
  if (!linkHeader) return null;
  const nextPart = linkHeader.split(',').find(part => part.includes('rel="next"'));
  if (!nextPart) return null;
  const match = nextPart.match(/<([^>]+)>/);
  return match ? match[1] : null;
}

async function request(url) {
  const res = await fetch(url, {
    headers: {
      'Authentication': `bearer ${TOKEN}`,
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(30_000),
  });

  if (res.status === 429) {
    const retryAfterSec = Number(res.headers.get('retry-after') || 2);
    console.log(`[tiendanube] rate limited, waiting ${retryAfterSec}s`);
    await new Promise(r => setTimeout(r, retryAfterSec * 1000));
    return request(url);
  }

  if (!res.ok) {
    throw new Error(`Tiendanube API error ${res.status}: ${await res.text()}`);
  }

  return { data: await res.json(), next: parseNextLink(res.headers.get('link')) };
}

// Escritura con cuerpo JSON: mismas credenciales y manejo de 429 que `request`.
async function writeRequest(url, method, body) {
  const res = await fetch(url, {
    method,
    headers: {
      'Authentication': `bearer ${TOKEN}`,
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });

  if (res.status === 429) {
    const retryAfterSec = Number(res.headers.get('retry-after') || 2);
    console.log(`[tiendanube] rate limited, waiting ${retryAfterSec}s`);
    await new Promise(r => setTimeout(r, retryAfterSec * 1000));
    return writeRequest(url, method, body);
  }

  if (!res.ok) {
    throw new Error(`Tiendanube API error ${res.status}: ${await res.text()}`);
  }

  // Un PUT puede responder sin cuerpo: no es un error.
  const text = await res.text();
  return { data: text ? JSON.parse(text) : null };
}

export async function fetchAllPages(resource, params = {}) {
  const query = new URLSearchParams({ per_page: '200', ...params }).toString();
  let url = `${BASE_URL}/${STORE_ID}/${resource}?${query}`;
  const results = [];

  while (url) {
    const { data, next } = await request(url);
    results.push(...data);
    url = next;
  }

  return results;
}

export async function fetchOrdersSince(sinceISO) {
  const params = sinceISO ? { updated_at_min: sinceISO } : {};
  return fetchAllPages('orders', params);
}

export async function fetchAllProducts() {
  return fetchAllPages('products');
}

const ORDER_FIELDS = 'id,number,created_at,customer,contact_name,contact_phone,contact_email,contact_identification,shipping_address';

function shippingAddressString(a) {
  if (!a) return '';
  const street = [a.address, a.number, a.floor].filter((p) => p !== undefined && p !== null && String(p).trim()).join(' ');
  const parts = [street, a.locality, a.city, a.province].filter((p) => p && String(p).trim());
  const zip = a.zipcode && String(a.zipcode).trim() ? ` (${String(a.zipcode).trim()})` : '';
  return parts.join(', ') + zip;
}

// Busca un pedido por su número visible (el que ven clientes y equipo).
export async function findOrderByNumber(number, req = request) {
  const n = String(number ?? '').trim();
  if (!/^\d+$/.test(n)) throw new Error('Número de pedido inválido');
  let data;
  try {
    ({ data } = await req(`${BASE_URL}/${STORE_ID}/orders?q=${n}&per_page=50&fields=${ORDER_FIELDS}`));
  } catch (e) {
    if (/error 404/.test(e?.message ?? '')) return null; // "Last page is 0": no hay resultados
    throw e;
  }
  const o = (Array.isArray(data) ? data : []).find((x) => String(x.number) === n);
  if (!o) return null;
  const c = o.customer ?? {};
  return {
    id: o.id,
    number: String(o.number),
    createdAt: o.created_at,
    customer: {
      name: o.contact_name || c.name || '',
      email: o.contact_email || c.email || '',
      phone: o.contact_phone || c.phone || '',
      identification: o.contact_identification || c.identification || '',
    },
    shippingAddress: shippingAddressString(o.shipping_address),
    shippingZip: o.shipping_address?.zipcode ? String(o.shipping_address.zipcode).trim() : '',
    shippingProvince: o.shipping_address?.province ? String(o.shipping_address.province).trim() : '',
  };
}

// Cupón por código exacto (el filtro q= busca por substring, sin distinguir mayúsculas).
export async function findCouponByCode(code, req = request) {
  const c = String(code ?? '').trim().toUpperCase();
  if (!c) return null;
  let data;
  try {
    ({ data } = await req(`${BASE_URL}/${STORE_ID}/coupons?q=${encodeURIComponent(c)}&per_page=50`));
  } catch (e) {
    if (/error 404/.test(e?.message ?? '')) return null;
    throw e;
  }
  return (Array.isArray(data) ? data : []).find((x) => String(x.code).toUpperCase() === c) ?? null;
}

// Activa o desactiva un cupón (una gift card desactivada no se puede usar en la tienda).
export async function setCouponValid(couponId, valid, write = writeRequest) {
  await write(`${BASE_URL}/${STORE_ID}/coupons/${encodeURIComponent(couponId)}`, 'PUT', { valid: Boolean(valid) });
}

// Crea un cupón y devuelve el cupón creado (con su id).
export async function createCoupon(body, write = writeRequest) {
  const { data } = await write(`${BASE_URL}/${STORE_ID}/coupons`, 'POST', body);
  return data;
}

// Cambia campos de un cupón (valor, vigencia…).
export async function updateCoupon(couponId, patch, write = writeRequest) {
  const { data } = await write(`${BASE_URL}/${STORE_ID}/coupons/${encodeURIComponent(couponId)}`, 'PUT', patch);
  return data;
}

// Todos los cupones cuyo código contiene `q` (todas las páginas).
export async function findCouponsByQuery(q, req = request) {
  let url = `${BASE_URL}/${STORE_ID}/coupons?q=${encodeURIComponent(q)}&per_page=200`;
  const out = [];
  while (url) {
    let res;
    try {
      res = await req(url);
    } catch (e) {
      if (/error 404/.test(e?.message ?? '')) break;
      throw e;
    }
    out.push(...(Array.isArray(res.data) ? res.data : []));
    url = res.next ?? null;
  }
  return out;
}
