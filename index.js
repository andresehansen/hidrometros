/**
 * index.js - Worker / Backend Bot para GitHub Actions (Reporte Fluvial)
 * ---------------------------------------------------------------------
 * Este archivo NO es parte del frontend del navegador.
 * Es ejecutado automáticamente cada hora por GitHub Actions (.github/workflows/reporte.yml).
 * Responsabilidades:
 *  1. Consultar APIs oficiales (AGPSE, INA, CARU, PNA, SHN, Open-Meteo).
 *  2. Consolidar el historial de lecturas y calcular tendencias.
 *  3. Generar y commitear data.json (schemaVersion 1.0.0).
 */
const https = require('https');  // necesario para TLS inválido en AGPSE / SHN
const http  = require('http');
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const urlLaPlata    = "https://hidrografia.agpse.gob.ar/histdat/LAPLATA.dat";
const urlClima      = "https://api.open-meteo.com/v1/forecast?latitude=-34.8339&longitude=-57.8803&current=temperature_2m,wind_speed_10m,wind_direction_10m,wind_gusts_10m,pressure_msl,uv_index&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m,pressure_msl&past_hours=3&forecast_hours=12&timezone=America/Argentina/Buenos_Aires";
const urlAguaMarine = "https://marine-api.open-meteo.com/v1/marine?latitude=-34.80&longitude=-57.80&current=sea_surface_temperature&timezone=America/Argentina/Buenos_Aires";
const urlPronostico      = "https://www.hidro.gov.ar/oceanografia/pronostico.asp";
const urlApiPronostico   = "https://api.shn.gob.ar/pronostico-mareologico/ultimo";
const urlAACRioPla       = "https://www.hidro.gov.ar/oceanografia/AACRIOPLA.asp";
const urlApiAlertasSHN = "https://api.shn.gob.ar/alerta/avisos/vigentes";
const urlPNAXml        = "https://serviciosp.prefecturanaval.gob.ar/externo/ConsultaAlturas/Servicios/ConsultaAlturasUltimoRegistro";
// Nota: hidrografia2 presenta timeouts en TLS/HTTPS, usamos HTTP primario con fallback
const urlIguazu     = "http://hidrografia2.agpse.gob.ar/histdat/PUERTO_IGUAZU.dat";
const urlConcordia  = "http://190.0.152.194:8080/alturas/web/user/alturas";

// --- FUNCIONES AUXILIARES ---

function gradosACardinal(grados) {
    const dir = ['Norte (N)', 'Noreste (NE)', 'Este (E)', 'Sureste (SE)', 'Sur (S)', 'Suroeste (SW)', 'Oeste (W)', 'Noroeste (NW)'];
    return dir[Math.round(grados / 45) % 8];
}

function obtenerHoraArgentina() {
    return new Date(new Date().toLocaleString("en-US", { timeZone: "America/Argentina/Buenos_Aires" }));
}

function formatoFechaAPI(fecha) {
    return `${fecha.getFullYear()}-${(fecha.getMonth()+1).toString().padStart(2,'0')}-${fecha.getDate().toString().padStart(2,'0')}`;
}

function parseFechaArgentina(fechaStr, horaStr) {
    if (!fechaStr || !horaStr) return null;
    const [d, m, y] = fechaStr.split('/');
    const [hh, mm]  = horaStr.split(':');
    if (!d || !m || !y || !hh || !mm) return null;
    return new Date(`${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}T${hh.padStart(2, '0')}:${mm.padStart(2, '0')}:00-03:00`);
}

function esAntiguo(fechaMedicion, maxHoras = 24) {
    if (!fechaMedicion) return false;
    const t = fechaMedicion instanceof Date ? fechaMedicion.getTime() : new Date(fechaMedicion).getTime();
    if (isNaN(t)) return false;
    return Math.abs(Date.now() - t) / 36e5 > maxHoras;
}

// Request HTTP/HTTPS robusto que tolera certificados autofirmados/viejos, redirecciones y charset ISO-8859-1 (ASP)
function requestHttps(url, timeoutMs = 15000, extraHeaders = {}, redirectsLeft = 3) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const options = {
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method: 'GET',
            rejectUnauthorized: false,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                'Accept': 'application/json,text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'es-AR,es;q=0.9,en;q=0.8',
                'Cache-Control': 'no-cache',
                ...extraHeaders
            }
        };
        const client = u.protocol === 'https:' ? https : http;
        const req = client.request(options, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
                const nextUrl = new URL(res.headers.location, url).toString();
                res.resume();
                return resolve(requestHttps(nextUrl, timeoutMs, extraHeaders, redirectsLeft - 1));
            }
            const chunks = [];
            res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
            res.on('end', () => {
                const buf = Buffer.concat(chunks);
                const ct = (res.headers['content-type'] || '').toLowerCase();
                let data;
                if (/iso-8859-1|windows-1252|latin1/i.test(ct)) {
                    data = buf.toString('latin1');
                } else {
                    const utf8Text = buf.toString('utf8');
                    // Si el HTML declara ISO-8859-1 / windows-1252 o aparecen reemplazos UTF-8 inválidos, decodificar como latin1
                    if (/charset\s*=\s*["']?(?:iso-8859-1|windows-1252)/i.test(utf8Text) || utf8Text.includes('\uFFFD')) {
                        data = buf.toString('latin1');
                    } else {
                        data = utf8Text;
                    }
                }
                resolve({
                    ok: res.statusCode >= 200 && res.statusCode < 300,
                    status: res.statusCode,
                    text: () => Promise.resolve(data),
                    json: () => Promise.resolve(JSON.parse(data))
                });
            });
        });
        req.on('error', reject);
        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error(`timeout (${timeoutMs}ms)`));
        });
        req.end();
    });
}

// --- HELPER SHN (SERVICIO DE HIDROGRAFÍA NAVAL - ALTURAS DE MAREA / api.shn.gob.ar) ---
let cacheSHNMareas = null;
let shnMareasConsultado = false;

async function obtenerDatosSHNMareas() {
    if (shnMareasConsultado) return cacheSHNMareas;
    shnMareasConsultado = true;
    const headersSHN = {
        'Origin': 'https://www.hidro.gob.ar',
        'Referer': 'https://www.hidro.gob.ar/oceanografia/AlturasMareas.asp',
        'Accept': 'application/json'
    };
    try {
        console.log("  → Consultando API oficial SHN (api.shn.gob.ar/altura-mareas/)...");
        const res = await requestHttps('https://api.shn.gob.ar/altura-mareas/', 12000, headersSHN);
        if (res.ok) {
            const json = await res.json();
            cacheSHNMareas = Array.isArray(json?.data) ? json.data : null;
            if (cacheSHNMareas) {
                console.log(`  ✅ API SHN Altura Mareas: ${cacheSHNMareas.length} intervalos recibidos.`);
            }
        } else {
            console.log(`  ⚠️ API SHN Altura Mareas: HTTP ${res.status}`);
        }
    } catch (e) {
        console.log(`  ⚠️ Aviso API SHN Altura Mareas: ${e.message}`);
    }
    return cacheSHNMareas;
}

async function fetchSHN_AlturasHorarias(cod = 'LPLA', nombrePuerto = 'La Plata') {
    // 1. Intentar nueva API oficial api.shn.gob.ar/altura-mareas/ (una sola consulta cacheada para todas las estaciones)
    try {
        const intervalos = await obtenerDatosSHNMareas();
        if (intervalos && intervalos.length > 0) {
            const historial = [];
            for (const bloque of intervalos) {
                const valores = Array.isArray(bloque?.valores) ? bloque.valores : [];
                const item = valores.find(v => v?.estacion?.codigo?.toUpperCase() === cod.toUpperCase());
                if (item && item.altura !== null && item.altura !== undefined && !isNaN(parseFloat(item.altura))) {
                    const fhRaw = item.fechaHora || bloque.intervalo;
                    const fh = formatearFechaHoraSHN(fhRaw);
                    if (fh.fecha && fh.hora) {
                        historial.push({
                            altura: parseFloat(item.altura).toFixed(2),
                            fechaStr: fh.fecha,
                            horaStr: fh.hora,
                            iso: fhRaw
                        });
                    }
                }
            }
            if (historial.length > 0) {
                // Ordenar cronológicamente y tomar la lectura más reciente
                historial.sort((a, b) => new Date(a.iso) - new Date(b.iso));
                const ult = historial[historial.length - 1];
                const fechaMed = parseFechaArgentina(ult.fechaStr, ult.horaStr);
                const antiguo = esAntiguo(fechaMed, 3);
                console.log(`  ✅ SHN API ${nombrePuerto} (${cod}): ${ult.altura}m @ ${ult.fechaStr} ${ult.horaStr}`);
                return {
                    altura: ult.altura,
                    horaStr: ult.horaStr,
                    fechaStr: ult.fechaStr,
                    fuente: 'SHN',
                    antiguo,
                    historialLecturas: historial.map(({ altura, fechaStr, horaStr }) => ({ altura, fechaStr, horaStr }))
                };
            }
        }
    } catch (e) { console.log(`  ⚠️ Error procesando SHN ${cod}: ${e.message}`); }

    // 2. Fallback a API v1 clásica (hidro.gob.ar/api/v1/AlturasHorarias)
    const ahora = obtenerHoraArgentina();
    const pad = v => v.toString().padStart(2, '0');
    const fechaReq = `${ahora.getFullYear()}${pad(ahora.getMonth() + 1)}${pad(ahora.getDate())}${pad(ahora.getHours())}${pad(ahora.getMinutes())}`;
    try {
        console.log(`  → SHN API v1 fallback para ${cod} (${fechaReq})...`);
        const url = `https://www.hidro.gob.ar/api/v1/AlturasHorarias/${cod}/${fechaReq}`;
        const res = await requestHttps(url, 10000);
        if (res.ok) {
            const data = await res.json();
            const lecturas = data.lecturas || [];
            if (lecturas.length > 0) {
                const ult = lecturas[lecturas.length - 1];
                const fechaMed = new Date(`${ult.fecha}-03:00`);
                const [dPart, tPart] = ult.fecha.split('T');
                const [y, m, d] = dPart.split('-');
                const hhmm = tPart.substring(0, 5);
                const fechaStr = `${d}/${m}/${y}`;
                const altStr = parseFloat(ult.altura).toFixed(2);
                const antiguo = esAntiguo(fechaMed, 3);
                const historial = lecturas.map(l => {
                    const [dp, tp] = l.fecha.split('T');
                    const [ly, lm, ld] = dp.split('-');
                    return {
                        altura: parseFloat(l.altura).toFixed(2),
                        fechaStr: `${ld}/${lm}/${ly}`,
                        horaStr: tp.substring(0, 5)
                    };
                });
                console.log(`  ✅ SHN API v1 ${nombrePuerto}: ${altStr}m @ ${fechaStr} ${hhmm}`);
                return {
                    altura: altStr,
                    horaStr: hhmm,
                    fechaStr: fechaStr,
                    fuente: 'SHN',
                    antiguo,
                    historialLecturas: historial
                };
            }
        } else {
            console.log(`  ⚠️ SHN API v1 ${cod}: HTTP ${res.status}`);
        }
    } catch (e) { console.log(`  ⚠️ Aviso API v1 SHN ${cod}: ${e.message}`); }

    return null;
}

// --- HELPER SHN: AVISOS, ALERTAS Y CESES DEL RÍO DE LA PLATA (API OFICIAL SHN / AACRIOPLA.asp) ---
function formatearFechaHoraSHN(isoStr) {
    if (!isoStr || typeof isoStr !== 'string') return { fecha: null, hora: null, completo: null };
    const m = isoStr.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})/);
    if (!m) return { fecha: null, hora: null, completo: isoStr };
    const fecha = `${m[3]}/${m[2]}/${m[1]}`;
    const hora = m[4];
    return { fecha, hora, completo: `${fecha} ${hora} hs` };
}

async function fetchSHN_AACRIOPLA(datosAnteriores = null) {
    try {
        console.log("  → Consultando API oficial de Avisos y Alertas SHN (api.shn.gob.ar)...");
        const res = await requestHttps(urlApiAlertasSHN, 12000, {
            'Origin': 'https://www.hidro.gov.ar',
            'Referer': 'https://www.hidro.gov.ar/oceanografia/AACRIOPLA.asp',
            'Accept': 'application/json'
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const lista = Array.isArray(data) ? data : (data ? [data] : []);

        // Filtrar avisos correspondientes al Río de la Plata (excluyendo Costa Atlántica u otras zonas)
        const avisoRio = lista.find(item =>
            item && /r[ií]o\s+de\s+la\s+plata|caba|conurbano/i.test(item.zona || '')
        );

        if (!avisoRio) {
            console.log("  ✅ SHN API Alertas: Sin avisos ni alertas vigentes para el Río de la Plata.");
            return {
                activo: false,
                tipo: "normal",
                nivelAlerta: "verde",
                titulo: "Sin avisos ni alertas vigentes (SHN)",
                emision: null,
                comunicado: "El Centro de Prevención de Crecidas del SHN no registra avisos, alertas ni ceses vigentes para el Río de la Plata.",
                pronosticosPuertos: {},
                puertosDetalle: [],
                fuente: "SHN - Centro de Prevención de Crecidas",
                urlOficial: urlAACRioPla,
                actualizadoEn: new Date().toISOString()
            };
        }

        const rawTipo = (avisoRio.tipo || '').trim();
        const rawFenomeno = (avisoRio.fenomeno || '').trim();
        let tipo = "crecida";
        let nivelAlerta = "naranja";
        if (/cese/i.test(rawTipo)) {
            tipo = "cese";
            nivelAlerta = "verde";
        } else if (/bajante/i.test(rawFenomeno) || /bajante/i.test(rawTipo)) {
            tipo = "bajante";
            nivelAlerta = "amarillo";
        } else if (/alerta/i.test(rawTipo)) {
            tipo = "alerta";
            nivelAlerta = "rojo";
        }

        const numTxt = avisoRio.numero ? ` Nro. ${avisoRio.numero}` : '';
        const fenTxt = rawFenomeno ? ` POR ${rawFenomeno.toUpperCase()}` : '';
        const titulo = `${(rawTipo || 'AVISO').toUpperCase()}${fenTxt}${numTxt} — Río de la Plata`;

        const emisionObj = formatearFechaHoraSHN(avisoRio.fechaHora);
        const pronosticosPuertos = {};
        const puertosDetalle = [];

        if (tipo !== 'cese' && Array.isArray(avisoRio.puertos)) {
            for (const p of avisoRio.puertos) {
                const nombreP = (p?.puerto || '').trim();
                const valores = Array.isArray(p?.valores) ? p.valores : [];
                if (!nombreP || valores.length === 0) continue;

                // Seleccionar el valor extremo (máximo para crecida, mínimo para bajante)
                const validos = valores.filter(v => v && v.altura !== null && v.altura !== undefined && !isNaN(parseFloat(v.altura)));
                if (validos.length === 0) continue;

                const elegido = validos.reduce((best, cur) => {
                    const aCur = parseFloat(cur.altura);
                    const aBest = parseFloat(best.altura);
                    return tipo === 'bajante' ? (aCur < aBest ? cur : best) : (aCur > aBest ? cur : best);
                }, validos[0]);

                const fh = formatearFechaHoraSHN(elegido.fechaHora);
                const infoPico = {
                    nombre: nombreP,
                    altura: parseFloat(elegido.altura).toFixed(2),
                    hora: fh.hora,
                    fecha: fh.fecha
                };
                puertosDetalle.push(infoPico);

                if (/la\s+plata/i.test(nombreP)) pronosticosPuertos.laplata = infoPico;
                else if (/buenos\s+aires|d[áa]rsena\s*f|pescadores/i.test(nombreP)) pronosticosPuertos.buenosaires = infoPico;
                else if (/san\s+fernando/i.test(nombreP)) pronosticosPuertos.sanfernando = infoPico;
                else if (/mart[ií]n\s+garc[ií]a|atalaya/i.test(nombreP)) pronosticosPuertos.martingarcia = infoPico;
            }
        }

        const comunicado = (avisoRio.texto || '').replace(/\s+/g, ' ').trim();
        console.log(`  🚨 SHN API Alertas ACTIVO [${tipo.toUpperCase()}]: ${titulo} (${puertosDetalle.length} puertos)`);

        return {
            activo: true,
            tipo,
            nivelAlerta,
            titulo,
            zona: (avisoRio.zona || '').replace(/\s+/g, ' ').trim(),
            emision: emisionObj.completo,
            comunicado,
            pronosticosPuertos,
            puertosDetalle,
            fuente: "SHN - Centro de Prevención de Crecidas",
            urlOficial: urlAACRioPla,
            actualizadoEn: new Date().toISOString()
        };
    } catch (e) {
        console.log(`  ⚠️ Error consultando API Alertas SHN: ${e.message}`);
        const prev = datosAnteriores?.avisoOficialSHN;
        const prevEsBasura = !prev
            || prev.titulo === 'ALERTAS'
            || /pronomarea@hidro\.gov\.ar|Follow @SHN_ALERTAS/i.test(prev.comunicado || '');
        const prevVigente = !prevEsBasura && prev.actualizadoEn && !esAntiguo(prev.actualizadoEn, 12);

        if (prevVigente && prev.activo) {
            console.log("  ↩️ Manteniendo último boletín oficial válido de SHN.");
            return prev;
        }
        return {
            activo: false,
            tipo: "no_disponible",
            nivelAlerta: "info",
            titulo: "Avisos y Alertas Oficiales del SHN (Río de la Plata)",
            emision: null,
            comunicado: `La API oficial del SHN restringe consultas automáticas desde servidores cloud (${e.message}). Consultá el boletín oficial vigente directamente en hidro.gov.ar.`,
            pronosticosPuertos: {},
            puertosDetalle: [],
            fuente: "SHN - Centro de Prevención de Crecidas",
            urlOficial: urlAACRioPla,
            actualizadoEn: new Date().toISOString()
        };
    }
}

// --- HELPERS INA ---

// Convierte una observación INA a nuestro formato estándar
function parsearObsINA(prop) {
    const fechaZ  = new Date(prop.fecha);
    const argTime = new Date(fechaZ.getTime() - 3 * 3600 * 1000);
    const fecha   = `${argTime.getUTCDate().toString().padStart(2,'0')}/${(argTime.getUTCMonth()+1).toString().padStart(2,'0')}/${argTime.getUTCFullYear()}`;
    const hora    = `${argTime.getUTCHours().toString().padStart(2,'0')}:${argTime.getUTCMinutes().toString().padStart(2,'0')}`;
    const antiguo = esAntiguo(fechaZ);
    const tag     = antiguo ? " ⚠️ (Dato viejo)" : " (Fuente: INA)";
    return {
        altura:   parseFloat(prop.valor).toFixed(2),
        horaStr:  hora,
        fechaStr: fecha,
        fuente:   "INA",
        antiguo,
        textoFB:  `${parseFloat(prop.valor).toFixed(2)}m (a las ${hora} hs)${tag}`
    };
}

// Detecta si un sensor electrónico está trabado/saturado con múltiples lecturas idénticas
function sensorEstaTrabado(arr) {
    if (!arr || arr.length < 6) return false;
    const ultimas = arr.slice(-6);
    const primerValor = ultimas[0]?.valor;
    if (primerValor === null || primerValor === undefined || isNaN(primerValor)) return false;
    return ultimas.every(o => Math.abs(o.valor - primerValor) < 0.001);
}

// --- Plan B opción 1: API a5 por series_id (más directa y estable) ---
async function fetchINA_a5(seriesIds, nombrePuerto) {
    const hoy    = obtenerHoraArgentina();
    // Ventana amplia: 7 días
    const inicio = new Date(hoy); inicio.setDate(hoy.getDate() - 7);
    const fin    = new Date(hoy); fin.setDate(hoy.getDate() + 2);

    let mejorOpcion = null;

    for (const sid of seriesIds) {
        try {
            console.log(`  → INA a5 series_id=${sid} para ${nombrePuerto}...`);
            const url = `https://alerta.ina.gob.ar/a5/obs/puntual/series/${sid}/observaciones?timestart=${formatoFechaAPI(inicio)}&timeend=${formatoFechaAPI(fin)}`;
            const res = await fetch(url, {
                headers: { "User-Agent": "Mozilla/5.0", "Accept": "application/json" },
                signal: AbortSignal.timeout(15000)
            });
            if (!res.ok) { console.log(`  ⚠️ a5 series ${sid}: HTTP ${res.status}`); continue; }
            const data = await res.json();
            const arr  = Array.isArray(data) ? data : (data.observaciones || []);
            const obs  = arr.length > 0 ? arr[arr.length - 1] : null;

            if (obs && obs.valor !== null && obs.valor !== undefined) {
                const trabado = sensorEstaTrabado(arr);
                if (trabado) {
                    console.log(`  ⚠️ a5 series_id=${sid}: Sensor trabado/saturado en ${obs.valor}m con múltiples lecturas idénticas.`);
                    // Si hay más de una serie para probar, saltamos a la siguiente alternativa
                    if (seriesIds.length > 1) {
                        continue;
                    }
                }

                console.log(`  ✅ a5 series_id=${sid}: ${obs.valor}m @ ${obs.timestart}${trabado ? ' ⚠️ [TRABADO/SATURADO]' : ''}`);
                const fechaZ  = new Date(obs.timestart);
                const argTime = new Date(fechaZ.getTime() - 3 * 3600 * 1000);
                const antiguo = esAntiguo(fechaZ);
                const dd   = argTime.getUTCDate().toString().padStart(2,'0');
                const mm   = (argTime.getUTCMonth()+1).toString().padStart(2,'0');
                const yyyy = argTime.getUTCFullYear();
                const hh   = argTime.getUTCHours().toString().padStart(2,'0');
                const min  = argTime.getUTCMinutes().toString().padStart(2,'0');

                // Las series 9 (Pto Iguazú id 20), 65 (San Javier) y 68 (Santo Tomé) son escalas oficiales de Prefectura (PNA)
                const esPNA = (sid === 9 || sid === 65 || sid === 68);
                const fuente = esPNA ? "PNA" : "INA";
                const tag  = antiguo ? " ⚠️ (Dato viejo)" : ` (Fuente: ${fuente})`;

                // Construir lote histórico de la serie (permite poblar curvas y gráficos)
                const historialLecturas = [];
                for (const item of arr) {
                    if (item && item.valor !== null && item.valor !== undefined && !isNaN(parseFloat(item.valor))) {
                        const fZ = new Date(item.timestart);
                        const aT = new Date(fZ.getTime() - 3 * 3600 * 1000);
                        const dStr = `${aT.getUTCDate().toString().padStart(2,'0')}/${(aT.getUTCMonth()+1).toString().padStart(2,'0')}/${aT.getUTCFullYear()}`;
                        const hStr = `${aT.getUTCHours().toString().padStart(2,'0')}:${aT.getUTCMinutes().toString().padStart(2,'0')}`;
                        historialLecturas.push({
                            altura: parseFloat(item.valor).toFixed(2),
                            fechaStr: dStr,
                            horaStr: hStr
                        });
                    }
                }

                const resultado = {
                    altura:   parseFloat(obs.valor).toFixed(2),
                    horaStr:  `${hh}:${min}`,
                    fechaStr: `${dd}/${mm}/${yyyy}`,
                    fuente:   fuente,
                    antiguo,
                    ts:       fechaZ.getTime(),
                    trabado,
                    historialLecturas,
                    textoFB:  `${parseFloat(obs.valor).toFixed(2)}m (a las ${hh}:${min} hs)${tag}`
                };

                // Si encontramos un dato reciente no antiguo y no trabado, lo retornamos de inmediato
                if (!antiguo && !trabado) {
                    return resultado;
                }

                // Si es antiguo o trabado, lo guardamos como candidato por si ninguna otra serie tiene dato nuevo
                if (!mejorOpcion) {
                    mejorOpcion = resultado;
                }
            }
        } catch(e) { console.log(`  ⚠️ a5 series ${sid} error: ${e.message}`); }
    }
    return mejorOpcion;
}

// --- Plan B opción 2: GeoServer WMS por bbox (fallback geográfico) ---
async function fetchINA_geoserver(bbox, nombrePuerto) {
    try {
        console.log(`  → INA GeoServer bbox para ${nombrePuerto}...`);
        const hoy    = obtenerHoraArgentina();
        const inicio = new Date(hoy); inicio.setDate(hoy.getDate() - 5);
        const fin    = new Date(hoy); fin.setDate(hoy.getDate() + 1);

        const url = `https://alerta.ina.gob.ar/geoserver/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetFeatureInfo&FORMAT=image%2Fpng&TRANSPARENT=true&QUERY_LAYERS=public2%3Aultimas_alturas_con_timeseries&LAYERS=public2%3Aultimas_alturas_con_timeseries&VIEWPARAMS=timeStart%3A${formatoFechaAPI(inicio)}%3BtimeEnd%3A${formatoFechaAPI(fin)}%3B&STYLES=&INFO_FORMAT=application%2Fjson&FEATURE_COUNT=50&I=50&J=50&CRS=EPSG%3A4326&WIDTH=101&HEIGHT=101&BBOX=${bbox}`;
        const res  = await fetch(url, {
            headers: { "User-Agent": "Mozilla/5.0" },
            signal: AbortSignal.timeout(15000)
        });
        const data = await res.json();
        if (data.features && data.features.length > 0) {
            return parsearObsINA(data.features[0].properties);
        }
    } catch (e) { console.log(`  ⚠️ GeoServer ${nombrePuerto} error: ${e.message}`); }
    return null;
}

// --- Wrapper unificado ---
async function fetchGeoServerINA(bbox, nombrePuerto, seriesIds = []) {
    if (seriesIds.length > 0) {
        const res = await fetchINA_a5(seriesIds, nombrePuerto);
        if (res) return res;
    }
    return fetchINA_geoserver(bbox, nombrePuerto);
}

// --- Fuente primaria / respaldo Prefectura Naval Argentina (PNA - Servicio XML Oficial) ---
let cachePNARegistros = null;
let pnaConsultado = false;

function extraerTagXML(bloque, tag) {
    const m = bloque.match(new RegExp(`<(?:[\\w-]+:)?${tag}[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${tag}>`, 'i'));
    return m ? m[1].trim() : '';
}

function parsearFechaPNA(raw) {
    if (!raw) return null;
    const m = raw.match(/(\d{1,2})\/([A-Z]{3})\/(\d{2,4})\s*-\s*(\d{2})(\d{2})/i);
    if (!m) return null;
    const mesesMap = {
        JAN: '01', ENE: '01', FEB: '02', MAR: '03', APR: '04', ABR: '04',
        MAY: '05', JUN: '06', JUL: '07', AUG: '08', AGO: '08',
        SEP: '09', OCT: '10', NOV: '11', DEC: '12', DIC: '12'
    };
    const day = m[1].padStart(2, '0');
    const month = mesesMap[m[2].toUpperCase()];
    if (!month) return null;
    const year = m[3].length === 2 ? '20' + m[3] : m[3];
    const fechaStr = `${day}/${month}/${year}`;
    const horaStr = `${m[4]}:${m[5]}`;
    const fechaMed = parseFechaArgentina(fechaStr, horaStr);
    if (!fechaMed || isNaN(fechaMed.getTime())) return null;
    return { fechaStr, horaStr, fechaMed };
}

async function obtenerRegistrosPNA() {
    if (pnaConsultado) return cachePNARegistros;
    pnaConsultado = true;
    try {
        console.log("  → Consultando servicio XML oficial de alturas de PNA (ConsultaAlturasUltimoRegistro)...");
        const res = await requestHttps(urlPNAXml, 10000, { 'Accept': 'text/xml, application/xml, */*' });
        if (!res.ok) {
            console.log(`  ⚠️ PNA XML HTTP ${res.status}`);
            return null;
        }
        const xml = await res.text();
        const itemRegex = /<(?:[\w-]+:)?ReporteUltimoClass\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?ReporteUltimoClass>/gi;
        const registros = [];
        let m;
        while ((m = itemRegex.exec(xml)) !== null) {
            const b = m[1];
            registros.push({
                puerto:           extraerTagXML(b, 'Puerto'),
                rio:              extraerTagXML(b, 'Rio'),
                ultimoRegistro:   extraerTagXML(b, 'UltimoRegistro'),
                fechaHora:        extraerTagXML(b, 'FechaHora'),
                registroAnterior: extraerTagXML(b, 'RegistroAnterior'),
                fechaAnterior:    extraerTagXML(b, 'FechaAnterior'),
                variacion:        extraerTagXML(b, 'Variacion'),
                estado:           extraerTagXML(b, 'Estado'),
                alerta:           extraerTagXML(b, 'Alerta'),
                evacuacion:       extraerTagXML(b, 'Evacuacion')
            });
        }
        if (registros.length > 0) {
            cachePNARegistros = registros;
            console.log(`  ✅ PNA XML: ${registros.length} puertos recibidos.`);
        } else {
            console.log("  ⚠️ PNA XML: respuesta sin registros ReporteUltimoClass.");
        }
    } catch (e) {
        console.log(`  ⚠️ Aviso conexión PNA XML (${e.message}): posible geobloqueo/timeout para IPs cloud.`);
        cachePNARegistros = null;
    }
    return cachePNARegistros;
}

async function fetchPrefecturaPNA(nombrePuerto, puertoExacto, rioExacto = null) {
    try {
        const registros = await obtenerRegistrosPNA();
        if (!registros || registros.length === 0) return null;

        const targetPuerto = puertoExacto.toUpperCase();
        const targetRio = rioExacto ? rioExacto.toUpperCase() : null;

        const reg = registros.find(r =>
            r.puerto.toUpperCase() === targetPuerto &&
            (!targetRio || r.rio.toUpperCase() === targetRio)
        );
        if (!reg) return null;

        const altVal = parseFloat((reg.ultimoRegistro || '').replace(',', '.'));
        if (isNaN(altVal)) return null;

        const fh = parsearFechaPNA(reg.fechaHora);
        if (!fh) return null;

        const alt = altVal.toFixed(2);
        const antiguo = esAntiguo(fh.fechaMed);

        const historialLecturas = [];
        const altAntVal = parseFloat((reg.registroAnterior || '').replace(',', '.'));
        const fhAnt = parsearFechaPNA(reg.fechaAnterior);
        if (!isNaN(altAntVal) && fhAnt) {
            historialLecturas.push({
                altura: altAntVal.toFixed(2),
                fechaStr: fhAnt.fechaStr,
                horaStr: fhAnt.horaStr
            });
        }
        historialLecturas.push({
            altura: alt,
            fechaStr: fh.fechaStr,
            horaStr: fh.horaStr
        });

        console.log(`  ✅ PNA XML ${nombrePuerto}: ${alt}m @ ${fh.fechaStr} ${fh.horaStr} (${reg.estado || 'OK'})`);

        return {
            altura:   alt,
            horaStr:  fh.horaStr,
            fechaStr: fh.fechaStr,
            fuente:   "PNA",
            antiguo,
            ts:       fh.fechaMed.getTime(),
            historialLecturas
        };
    } catch (e) {
        console.log(`  ⚠️ Error procesando PNA XML ${nombrePuerto}:`, e.message);
    }
    return null;
}

// Helper compacto para extraer referencias internas del XML de PNA ya cacheado (sin nuevas peticiones)
async function obtenerResumenPNA(etiqueta, puertoExacto, rioExacto = null) {
    const registros = await obtenerRegistrosPNA();
    if (!registros || registros.length === 0) return null;
    const tP = puertoExacto.toUpperCase();
    const tR = rioExacto ? rioExacto.toUpperCase() : null;
    const reg = registros.find(r =>
        r.puerto.toUpperCase() === tP && (!tR || r.rio.toUpperCase() === tR)
    );
    if (!reg) return null;
    const altVal = parseFloat((reg.ultimoRegistro || '').replace(',', '.'));
    if (isNaN(altVal)) return null;
    const fh = parsearFechaPNA(reg.fechaHora);
    const est = (reg.estado || '').trim();
    const nivel = /EVACUACION/i.test(est) ? 'evacuacion' : (/ALERTA/i.test(est) ? 'alerta' : 'normal');
    return {
        nombre: etiqueta,
        altura: altVal.toFixed(2),
        estado: est || 'OK',
        nivel,
        horaStr: fh ? fh.horaStr : null,
        fechaStr: fh ? fh.fechaStr : null
    };
}

// --- HELPER PRONÓSTICOS OFICIALES INA (CUENCA DEL PLATA) ---
async function fetchPronosticosINA(datosAnteriores = null) {
    try {
        console.log("  → Consultando catálogo de pronósticos INA (seriesProno)...");
        const resCat = await fetch("https://alerta.ina.gob.ar/pub/datos/seriesProno&format=json", {
            headers: { "User-Agent": "Mozilla/5.0", "Accept": "application/json" },
            signal: AbortSignal.timeout(15000)
        });
        if (!resCat.ok) throw new Error(`HTTP ${resCat.status} en seriesProno`);
        const catJson = await resCat.json();
        const lista = catJson.data || [];
        if (lista.length === 0) throw new Error("Listado seriesProno vacío");

        const estacionesObjetivo = [
            { key: 'iguazu',     nombre: 'Puerto Iguazú', cuenca: 'Río Iguazú / Alto Paraná', var: 'Altura hidrométrica media semanal' },
            { key: 'corrientes', nombre: 'Corrientes',     cuenca: 'Río Paraná (Confluencia)', var: 'Altura hidrométrica media semanal' },
            { key: 'parana',     nombre: 'Paraná',         cuenca: 'Río Paraná Medio',         var: 'Altura hidrométrica media semanal' },
            { key: 'rosario',    nombre: 'Rosario',        cuenca: 'Río Paraná Inferior',      var: 'Altura hidrométrica media semanal' }
        ];

        const hoy = new Date();
        const timeStart = hoy.toISOString().split('T')[0];
        const futuro = new Date(hoy.getTime() + 25 * 86400000);
        const timeEnd = futuro.toISOString().split('T')[0];

        const resultado = {
            fuente: "Instituto Nacional del Agua (INA - SIyAH)",
            actualizadoEn: hoy.toISOString(),
            estaciones: {}
        };

        for (const est of estacionesObjetivo) {
            const s = lista.find(x => x.estacion_nombre === est.nombre && x.var_nombre === est.var);
            if (!s) {
                console.log(`  ⚠️ Serie no encontrada para ${est.nombre}`);
                continue;
            }

            try {
                const url = `https://alerta.ina.gob.ar/pub/datos/datosProno&seriesId=${s.seriesid}&corId=${s.corid}&timeStart=${timeStart}&timeEnd=${timeEnd}&format=json`;
                const rData = await fetch(url, {
                    headers: { "User-Agent": "Mozilla/5.0", "Accept": "application/json" },
                    signal: AbortSignal.timeout(12000)
                }).then(r => r.json());

                if (rData.data && rData.data.length > 0) {
                    const porFecha = {};
                    rData.data.forEach(p => {
                        const f = p.timestart.split('T')[0];
                        if (!porFecha[f]) porFecha[f] = [];
                        porFecha[f].push(parseFloat(p.valor));
                    });

                    const proyecciones = Object.entries(porFecha).map(([f, vals]) => {
                        vals.sort((a, b) => a - b);
                        const [yyyy, mm, dd] = f.split('-');
                        return {
                            fechaIso: f,
                            fechaStr: `${dd}/${mm}/${yyyy}`,
                            min: parseFloat(vals[0].toFixed(2)),
                            esperado: parseFloat((vals.length === 3 ? vals[1] : vals[0]).toFixed(2)),
                            max: parseFloat(vals[vals.length - 1].toFixed(2))
                        };
                    });

                    // Ordenar por fecha cronológicamente
                    proyecciones.sort((a, b) => new Date(a.fechaIso) - new Date(b.fechaIso));

                    // Calcular tendencia general entre la primera y última proyección
                    let tendencia = "estable";
                    if (proyecciones.length >= 2) {
                        const dif = proyecciones[proyecciones.length - 1].esperado - proyecciones[0].esperado;
                        if (dif > 0.15) tendencia = "crecida";
                        else if (dif < -0.15) tendencia = "bajante";
                    }

                    resultado.estaciones[est.key] = {
                        nombre: est.nombre,
                        cuenca: est.cuenca,
                        fechaEmision: s.forecastdate,
                        tendencia,
                        proyecciones
                    };
                    console.log(`  ✅ Pronóstico INA ${est.nombre}: ${proyecciones.length} semanas procesadas`);
                }
            } catch (e) {
                console.log(`  ⚠️ Error datosProno ${est.nombre}: ${e.message}`);
            }
        }

        if (Object.keys(resultado.estaciones).length > 0) {
            return resultado;
        }
    } catch (e) {
        console.log(`⚠️ Error general en pronósticos INA: ${e.message}`);
    }

    if (datosAnteriores?.pronosticosINA) {
        console.log("  ↩️ Manteniendo pronósticos INA anteriores.");
        return datosAnteriores.pronosticosINA;
    }
    return null;
}

// --- HELPER PRONÓSTICO DE SUDESTADA (RÍO DE LA PLATA) ---
function calcularPronosticoSudestada(lpDatos, pronostico, viento, avisoOficialSHN = null) {
    const alturaActual = lpDatos ? parseFloat(lpDatos.altura) : 0;
    const pleamar = pronostico?.pleamar;
    const pleamarAlt = pleamar ? parseFloat(pleamar.altura) : 0;
    const picoOficialLP = avisoOficialSHN?.activo && avisoOficialSHN?.pronosticosPuertos?.laplata
        ? parseFloat(avisoOficialSHN.pronosticosPuertos.laplata.altura)
        : 0;
    const velViento = viento ? parseFloat(viento.velocidad) : 0;
    const dirViento = viento?.direccion || "";

    // Viento del Sureste favorable a sudestada (SE, SSE, S, ESE)
    const esVientoSudeste = /SE|Sureste|Sur|SSE|ESE/i.test(dirViento) && velViento >= 20;
    const esVientoFuerte = esVientoSudeste && velViento >= 35;

    // Altura crítica proyectada (considera el pico oficial SHN CPC, la próxima pleamar o el nivel actual)
    const alturaProyectada = Math.max(alturaActual, pleamarAlt, picoOficialLP);

    let estado = "sin_riesgo";
    let nivelAlerta = "verde";
    let titulo = "🟢 Sin previsión de sudestada para las próximas 24 hs";
    let mensaje = pleamar
        ? `Pleamar máxima prevista: ${pleamarAlt.toFixed(2)}m (${pleamar.fecha} a las ${pleamar.hora} hs). Viento: ${velViento} km/h ${dirViento}. Condiciones habituales de marea.`
        : "Nivel de marea dentro de parámetros habituales.";

    if (avisoOficialSHN && avisoOficialSHN.activo && (avisoOficialSHN.tipo === 'alerta' || avisoOficialSHN.tipo === 'crecida')) {
        const esCritica = avisoOficialSHN.tipo === 'alerta' || alturaProyectada >= 2.80;
        estado = esCritica ? "alerta_critica" : "alerta_preventiva";
        nivelAlerta = esCritica ? "rojo" : "naranja";
        titulo = esCritica
            ? `🚨 ${avisoOficialSHN.titulo}`
            : `⚠️ ${avisoOficialSHN.titulo}`;
        const picoLP = avisoOficialSHN.pronosticosPuertos?.laplata;
        const picoTxt = picoLP
            ? ` Pico estimado en La Plata: ${picoLP.altura}m${picoLP.fecha ? ` el ${picoLP.fecha}` : ''}${picoLP.hora ? ` a las ${picoLP.hora} hs` : ''}.`
            : '';
        mensaje = `Boletín oficial vigente del Centro de Prevención de Crecidas (SHN).${picoTxt} Viento actual: ${velViento} km/h ${dirViento}.`;
    } else if (alturaProyectada >= 2.80) {
        estado = "alerta_critica";
        nivelAlerta = "rojo";
        titulo = "🚨 ALERTA ROJA: PREVISIÓN DE SUDESTADA CRÍTICA";
        mensaje = `Se prevé pleamar de ${alturaProyectada.toFixed(2)}m (supera umbral de evacuación de 2.80m)${pleamar ? ` hacia las ${pleamar.hora} hs del ${pleamar.fecha}` : ''}. Viento del ${dirViento} a ${velViento} km/h. Riesgo de anegamiento costero en Ensenada, Berisso, Quilmes y Tigre.`;
    } else if (alturaProyectada >= 2.50) {
        estado = "alerta_preventiva";
        nivelAlerta = "naranja";
        titulo = "⚠️ ALERTA NARANJA: PREVISIÓN DE SUDESTADA";
        mensaje = `Se prevé pleamar de ${alturaProyectada.toFixed(2)}m (supera umbral de alerta de 2.50m)${pleamar ? ` hacia las ${pleamar.hora} hs del ${pleamar.fecha}` : ''}. Viento del ${dirViento} a ${velViento} km/h. Se recomienda precaución en zonas bajas ribereñas.`;
    } else if (esVientoFuerte && alturaProyectada >= 2.10) {
        estado = "precaucion";
        nivelAlerta = "amarillo";
        titulo = "🟡 AVISO PREVENTIVO: VIENTO FUERTE DEL SE CON RÍO EN ASCENSO";
        mensaje = `Viento sostenido del ${dirViento} (${velViento} km/h) con pleamar esperada de ${alturaProyectada.toFixed(2)}m. Posible represamiento de aguas en la costa rioplatense.`;
    }

    return {
        estado,
        nivelAlerta,
        titulo,
        mensaje,
        alturaActual: alturaActual > 0 ? alturaActual.toFixed(2) : null,
        alturaProyectada: alturaProyectada > 0 ? alturaProyectada.toFixed(2) : null,
        proximaPleamar: pleamar || null,
        viento: viento ? { velocidad: velViento, direccion: dirViento, esSudeste: esVientoSudeste } : null,
        actualizadoEn: new Date().toISOString()
    };
}

// --- HELPER PRONÓSTICO EXPERIMENTAL: ARROYO BRAZO CHICO (+6 HS DESDE RÍO DE LA PLATA) ---
function sumarHorasArgentina(dateObj, horas) {
    if (!dateObj || isNaN(dateObj.getTime())) return null;
    const futuroUtc = new Date(dateObj.getTime() + horas * 3600 * 1000);
    const arg = new Date(futuroUtc.getTime() - 3 * 3600 * 1000);
    const dd = arg.getUTCDate().toString().padStart(2, '0');
    const mm = (arg.getUTCMonth() + 1).toString().padStart(2, '0');
    const yyyy = arg.getUTCFullYear();
    const hh = arg.getUTCHours().toString().padStart(2, '0');
    const min = arg.getUTCMinutes().toString().padStart(2, '0');
    return { fechaStr: `${dd}/${mm}/${yyyy}`, fechaCorta: `${dd}/${mm}`, horaStr: `${hh}:${min}` };
}

function analizarVentanaHistorico(historico, refTs, horasAtrasInicio, horasAtrasFin) {
    if (!Array.isArray(historico) || historico.length < 2) return null;
    const puntos = historico
        .map(h => {
            const d = parseFechaArgentina(h.fechaStr, h.horaStr);
            const alt = parseFloat(h.altura);
            return (d && !isNaN(d.getTime()) && !isNaN(alt)) ? { ts: d.getTime(), alt, fechaStr: h.fechaStr, horaStr: h.horaStr } : null;
        })
        .filter(Boolean)
        .sort((a, b) => a.ts - b.ts);

    if (puntos.length < 2) return null;
    const tMin = refTs - horasAtrasInicio * 3600 * 1000;
    const tMax = refTs - horasAtrasFin * 3600 * 1000;
    const enVentana = puntos.filter(p => p.ts >= tMin && p.ts <= tMax);

    // Si la ventana reciente tiene menos de 2 puntos, usar los últimos 2 puntos disponibles
    const muestra = (enVentana.length >= 2) ? enVentana : (horasAtrasFin === 0 ? puntos.slice(-3) : []);
    if (muestra.length < 2) return null;

    const primero = muestra[0];
    const ultimo = muestra[muestra.length - 1];
    const delta = ultimo.alt - primero.alt;
    const estado = delta >= 0.08 ? 'creciendo' : (delta <= -0.08 ? 'bajando' : 'estable');
    return {
        estado,
        delta: parseFloat(delta.toFixed(2)),
        deltaStr: `${delta > 0 ? '+' : ''}${delta.toFixed(2)} m`,
        desdeHora: primero.horaStr,
        hastaHora: ultimo.horaStr,
        ultimoTs: ultimo.ts,
        ultimaAltura: ultimo.alt
    };
}

function calcularPronosticoBrazoChico(lpDatos, mgDatos, viento, pronostico, avisoOficialSHN, coDatos, entornoDelta = []) {
    if (!lpDatos) return null;

    const LAG_HORAS = 6;
    const lpAlt = parseFloat(lpDatos.altura);
    const lpFecha = lpDatos.ts ? new Date(lpDatos.ts) : parseFechaArgentina(lpDatos.fechaStr, lpDatos.horaStr);
    const refTs = (lpFecha && !isNaN(lpFecha.getTime())) ? lpFecha.getTime() : Date.now();

    // 1. Tendencia reciente en La Plata (últimas ~3-4 hs) -> lo que llegará a Brazo Chico en +6 hs
    const recLP = analizarVentanaHistorico(lpDatos.historico, refTs, 4, 0);
    const estadoLP = recLP ? recLP.estado : (
        lpDatos.tendencia?.estado === 'subiendo' ? 'creciendo'
            : (lpDatos.tendencia?.estado === 'bajando' ? 'bajando' : 'estable')
    );
    const deltaLPStr = recLP ? recLP.deltaStr : (lpDatos.tendencia?.diferencia ? `${lpDatos.tendencia.diferencia} m` : '0.00 m');

    // 2. Qué pasó en La Plata hace ~6 horas (ventana -9h a -5h) -> refleja lo que estaría pasando AHORA en Brazo Chico
    const hace6hLP = analizarVentanaHistorico(lpDatos.historico, refTs, 9, 5);
    let estadoActualTexto = "Régimen estable (sin pulso marcado en tránsito desde hace 6 hs).";
    let estadoActualClave = "estable";
    if (hace6hLP) {
        if (hace6hLP.estado === 'creciendo') {
            estadoActualClave = 'creciendo';
            estadoActualTexto = `En ascenso / recibiendo el pulso de crecida registrado en La Plata hace ~6 hs (${hace6hLP.deltaStr}).`;
        } else if (hace6hLP.estado === 'bajando') {
            estadoActualClave = 'bajando';
            estadoActualTexto = `En bajante / drenando en respuesta al descenso de La Plata de hace ~6 hs (${hace6hLP.deltaStr}).`;
        } else {
            estadoActualTexto = `Estable (La Plata se mantuvo sin grandes cambios hace ~6 hs: ${hace6hLP.deltaStr}).`;
        }
    }

    // 3. Validación con Isla Martín García (más cercana a la boca del Delta)
    let validacionMG = null;
    if (mgDatos && mgDatos.altura !== undefined) {
        const recMG = analizarVentanaHistorico(mgDatos.historico, refTs, 4, 0);
        const estMG = recMG ? recMG.estado : (
            mgDatos.tendencia?.estado === 'subiendo' ? 'creciendo'
                : (mgDatos.tendencia?.estado === 'bajando' ? 'bajando' : 'estable')
        );
        const coincide = (estMG === estadoLP);
        const etiquetaEstMG = estMG === 'creciendo' ? 'subiendo' : (estMG === 'bajando' ? 'bajando' : 'estable');
        validacionMG = {
            estado: estMG,
            coincide,
            altura: mgDatos.altura,
            texto: coincide
                ? `Confirmado por Isla Martín García (${mgDatos.altura} m, ${etiquetaEstMG}).`
                : `Isla Martín García (${mgDatos.altura} m) aún ${etiquetaEstMG}: la onda desde La Plata está en tránsito hacia el Delta.`
        };
    }

    // 4. Proyección +6 hs para Arroyo Brazo Chico
    const llegadaObj = sumarHorasArgentina(new Date(refTs), LAG_HORAS);
    const horaLlegada = llegadaObj ? `${llegadaObj.horaStr} hs (${llegadaObj.fechaCorta})` : '+6 hs';

    let proximaTendencia = 'estable';
    let proximoTitulo = '➡️ Sin cambios bruscos previstos (+6 hs)';
    let proximoDetalle = `El Río de la Plata en La Plata se mantiene estable (${lpDatos.altura} m, variación reciente ${deltaLPStr}). No se anticipan variaciones bruscas en Arroyo Brazo Chico hacia las ${horaLlegada}.`;

    if (estadoLP === 'creciendo') {
        proximaTendencia = 'creciendo';
        proximoTitulo = `⬆️ Crecida prevista hacia las ${llegadaObj ? llegadaObj.horaStr + ' hs' : '+6 hs'}`;
        proximoDetalle = `El Río de la Plata en La Plata está en ascenso (${lpDatos.altura} m, ${deltaLPStr} en las últimas horas). Por la demora habitual de ~6 hs, se espera que el repunte comience a notarse en Arroyo Brazo Chico alrededor de las ${horaLlegada}.`;
    } else if (estadoLP === 'bajando') {
        proximaTendencia = 'bajando';
        proximoTitulo = `⬇️ Bajante prevista hacia las ${llegadaObj ? llegadaObj.horaStr + ' hs' : '+6 hs'}`;
        proximoDetalle = `El Río de la Plata en La Plata está descendiendo (${lpDatos.altura} m, ${deltaLPStr} en las últimas horas). Por la demora habitual de ~6 hs, se espera que el drenaje / bajante se refleje en Arroyo Brazo Chico alrededor de las ${horaLlegada}.`;
    }

    // 5. Proyección de pico oficial SHN o pleamar (+6 hs)
    let picoProyectado = null;
    const picoSHNLP = avisoOficialSHN?.activo && avisoOficialSHN.tipo !== 'cese'
        ? avisoOficialSHN.pronosticosPuertos?.laplata
        : null;
    if (picoSHNLP && picoSHNLP.fecha && picoSHNLP.hora) {
        const fPicoLP = parseFechaArgentina(picoSHNLP.fecha, picoSHNLP.hora);
        const arriboPico = sumarHorasArgentina(fPicoLP, LAG_HORAS);
        if (arriboPico) {
            picoProyectado = {
                origen: 'Alerta Oficial SHN (La Plata)',
                horaOrigen: `${picoSHNLP.hora} hs (${picoSHNLP.fecha.slice(0, 5)})`,
                alturaReferenciaLP: `${picoSHNLP.altura} m`,
                arriboEstimado: `${arriboPico.horaStr} hs del ${arriboPico.fechaCorta}`,
                texto: `El pico oficial del SHN previsto en La Plata (${picoSHNLP.altura} m a las ${picoSHNLP.hora} hs) impactaría en Arroyo Brazo Chico hacia las ${arriboPico.horaStr} hs del ${arriboPico.fechaCorta} (+6 hs).`
            };
        }
    } else if (pronostico?.pleamar?.hora && pronostico?.pleamar?.fecha) {
        const anio = obtenerHoraArgentina().getFullYear();
        const fPlea = parseFechaArgentina(`${pronostico.pleamar.fecha}/${anio}`, pronostico.pleamar.hora);
        const arriboPlea = sumarHorasArgentina(fPlea, LAG_HORAS);
        if (arriboPlea) {
            picoProyectado = {
                origen: 'Pleamar SHN (La Plata)',
                horaOrigen: `${pronostico.pleamar.hora} hs (${pronostico.pleamar.fecha})`,
                alturaReferenciaLP: `${pronostico.pleamar.altura} m`,
                arriboEstimado: `${arriboPlea.horaStr} hs del ${arriboPlea.fechaCorta}`,
                texto: `La próxima pleamar en La Plata (${pronostico.pleamar.altura} m a las ${pronostico.pleamar.hora} hs) propagaría su máximo hacia Arroyo Brazo Chico cerca de las ${arriboPlea.horaStr} hs del ${arriboPlea.fechaCorta} (+6 hs).`
            };
        }
    }

    // 6. Factor Viento
    const velViento = viento ? parseFloat(viento.velocidad) : 0;
    const dirViento = viento?.direccion || '';
    const esVientoSudeste = /SE|Sureste|Sur|SSE|ESE|Este\s*\(E\)/i.test(dirViento) && velViento >= 20;
    const esVientoNoroeste = /NO|Noroeste|Norte|Oeste/i.test(dirViento) && velViento >= 20;

    let factorViento = {
        efecto: 'neutro',
        icono: '🌬️',
        texto: viento
            ? `Viento ${velViento} km/h ${dirViento}: incidencia moderada/baja sobre el escurrimiento.`
            : 'Datos de viento no disponibles.'
    };
    if (esVientoSudeste) {
        factorViento = {
            efecto: 'frena_drenaje',
            icono: '💨',
            texto: `Viento del ${dirViento} (${velViento} km/h): dificulta el drenaje del Delta y puede potenciar o sostener la crecida en Brazo Chico.`
        };
    } else if (esVientoNoroeste) {
        factorViento = {
            efecto: 'favorece_drenaje',
            icono: '🍃',
            texto: `Viento del ${dirViento} (${velViento} km/h): favorece el escurrimiento hacia el estuario y acelera la bajante.`
        };
    }
    if (viento?.rotacion?.rota) {
        const rotaASudeste = /SE|Sureste|Sur|SSE|ESE|Este\s*\(E\)/i.test(viento.rotacion.nuevaDireccion || '');
        factorViento.texto += rotaASudeste
            ? ` ⚠️ ${viento.rotacion.texto} (podría frenar el drenaje).`
            : ` 🔄 ${viento.rotacion.texto}.`;
    }

    // 7. Factor Río Uruguay (si Concordia viene alto)
    let factorUruguay = null;
    if (coDatos && parseFloat(coDatos.altura) >= 9.5) {
        factorUruguay = `Río Uruguay elevado (Concordia en ${coDatos.altura} m): aporta un nivel base más alto en el Delta inferior.`;
    }

    // 8. Semáforo de riesgo estimado (integrando validación real de entorno Delta PNA)
    const deltaValido = Array.isArray(entornoDelta) ? entornoDelta.filter(Boolean) : [];
    const deltaEnEvac = deltaValido.some(e => e.nivel === 'evacuacion');
    const deltaEnAlerta = deltaValido.some(e => e.nivel === 'alerta');

    let nivelRiesgo = 'normal';
    let etiquetaRiesgo = '🟢 Régimen Normal';
    if ((avisoOficialSHN?.activo && avisoOficialSHN.tipo === 'alerta') || lpAlt >= 2.80 || deltaEnEvac) {
        nivelRiesgo = 'critico';
        etiquetaRiesgo = '🚨 Riesgo Alto de Crecida (+6 hs)';
    } else if ((avisoOficialSHN?.activo && avisoOficialSHN.tipo === 'crecida') || lpAlt >= 2.50 || deltaEnAlerta || (lpAlt >= 2.00 && estadoLP === 'creciendo' && esVientoSudeste)) {
        nivelRiesgo = 'alerta';
        etiquetaRiesgo = '⚠️ Alerta por Crecida en Tránsito (+6 hs)';
    } else if ((recLP && recLP.delta >= 0.25) || (lpAlt >= 1.80 && esVientoSudeste)) {
        nivelRiesgo = 'atencion';
        etiquetaRiesgo = '🟡 Atención: Repunte en Tránsito (+6 hs)';
    }

    return {
        modelo: "Propagación Hidráulica (+6 hs desde Río de la Plata)",
        desfaseHoras: LAG_HORAS,
        nivelRiesgo,
        etiquetaRiesgo,
        estadoActual: {
            estado: estadoActualClave,
            texto: estadoActualTexto
        },
        proximaTendencia: {
            estado: proximaTendencia,
            horaEstimada: horaLlegada,
            titulo: proximoTitulo,
            detalle: proximoDetalle
        },
        referenciaLaPlata: {
            altura: lpDatos.altura,
            horaStr: lpDatos.horaStr,
            fechaStr: lpDatos.fechaStr,
            tendenciaReciente: estadoLP,
            variacionReciente: deltaLPStr
        },
        validacionMG,
        entornoDelta: deltaValido,
        picoProyectado,
        factorViento,
        factorUruguay,
        actualizadoEn: new Date().toISOString()
    };
}

// --- PUBLICAR data.json EN EL REPO ---
async function publicarDataJson(datos) {
    const token = process.env.GITHUB_TOKEN;
    const owner = process.env.GITHUB_REPOSITORY?.split('/')[0];
    const repo  = process.env.GITHUB_REPOSITORY?.split('/')[1];

    const fs = require('fs');
    try {
        fs.writeFileSync('data.json', JSON.stringify(datos, null, 2));
        console.log("✅ data.json guardado localmente en disco");
    } catch(e) { console.log("⚠️ Error escribiendo data.json local:", e.message); }

    if (!token || !owner || !repo) {
        console.log("⚠️  Sin GITHUB_TOKEN o GITHUB_REPOSITORY — omitiendo commit a GitHub Repo");
        return;
    }

    const contenido = Buffer.from(JSON.stringify(datos, null, 2)).toString('base64');
    const apiUrl    = `https://api.github.com/repos/${owner}/${repo}/contents/data.json`;

    let sha = undefined;
    try {
        const getRes = await fetch(apiUrl, {
            headers: { Authorization: `Bearer ${token}`, "User-Agent": "hidrometros-bot", "Accept": "application/vnd.github.v3+json" }
        });
        if (getRes.ok) {
            const getData = await getRes.json();
            sha = getData.sha;
        } else {
            console.log(`⚠️ No se pudo obtener el SHA anterior (HTTP ${getRes.status})`);
        }
    } catch (e) { console.log(`⚠️ Error red obteniendo SHA: ${e.message}`); }

    const body = {
        message: `datos: actualización ${datos.fechaReporte}`,
        content: contenido,
        ...(sha && { sha })
    };

    const putRes = await fetch(apiUrl, {
        method:  "PUT",
        headers: {
            Authorization:  `Bearer ${token}`,
            "Content-Type": "application/json",
            "User-Agent":   "hidrometros-bot",
            "Accept":       "application/vnd.github.v3+json"
        },
        body: JSON.stringify(body)
    });

    if (putRes.ok) {
        console.log("✅ data.json actualizado en el repo (Página Web al día)");
    } else {
        const err = await putRes.json();
        console.error("❌ Error actualizando data.json:", err.message);
    }
}

// --- ORQUESTADOR PRINCIPAL ---
async function obtenerDatos() {
    try {
        console.log("Iniciando recolección...");
        const ahora        = obtenerHoraArgentina();
        const fechaReporte = `${ahora.getDate().toString().padStart(2,'0')}/${(ahora.getMonth()+1).toString().padStart(2,'0')}/${ahora.getFullYear()} a las ${ahora.getHours().toString().padStart(2,'0')}:${ahora.getMinutes().toString().padStart(2,'0')} hs`;
        const hoy          = `${ahora.getDate().toString().padStart(2,'0')}/${(ahora.getMonth()+1).toString().padStart(2,'0')}/${ahora.getFullYear()}`;

        // 0. OBTENER DATOS HISTÓRICOS ANTERIORES DESDE EL REPO
        let datosAnteriores = {};
        try {
            console.log("  → Obteniendo data.json anterior para conservar historial...");
            const urlDataJson = `https://raw.githubusercontent.com/${process.env.GITHUB_REPOSITORY || 'andresehansen/hidrometros'}/main/data.json?t=${Date.now()}`;
            const resHist = await fetch(urlDataJson);
            if (resHist.ok) {
                datosAnteriores = await resHist.json();
            }
        } catch(e) {
            console.log("  ⚠️ No se pudo obtener el data.json anterior. Se empezará desde cero.");
        }

// Helper para parsear archivos .dat de AGPSE buscando la última lectura válida en v[3]
function parseAGPSE(txtDat) {
    const lines = txtDat.trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        const v = line.split(',');
        const cleanV3 = v[3] ? v[3].replace(/['"]/g, '') : '';
        const val3 = parseFloat(cleanV3);
        if (!isNaN(val3)) {
            const cleanDate = v[0].replace(/['"]/g, '');
            const [datePart, timePart] = cleanDate.split(' ');
            const [y, m, d] = datePart.split('-');
            const fechaMed = new Date(cleanDate.replace(' ', 'T') + '-03:00');
            const antiguo  = esAntiguo(fechaMed);
            const hhmm     = timePart.substring(0, 5);
            const fechaStr = `${d}/${m}/${y}`;
            const altStr   = val3.toFixed(2);
            return {
                altura:   altStr,
                horaStr:  hhmm,
                fechaStr: fechaStr,
                fuente:   "AGPSE",
                antiguo,
                ts:       fechaMed.getTime(),
                textoFB:  `${altStr}m (a las ${hhmm} hs)`
            };
        }
    }
    return null;
}

        // ---- 1. LA PLATA ----
        let lpDatos = null;

        // 1. Fuente Primaria: AGPSE (lecturas cada 10 minutos cuando funciona con normalidad)
        try {
            console.log("  → Fuente primaria AGPSE para La Plata...");
            const txtDat = await new Promise((resolve, reject) => {
                const req = https.request(urlLaPlata, { rejectUnauthorized: false }, (res) => {
                    let buf = '';
                    res.on('data', chunk => buf += chunk);
                    res.on('end', () => resolve(buf));
                });
                req.on('error', reject);
                req.setTimeout(15000, () => { req.destroy(new Error('timeout')); });
                req.end();
            });
            lpDatos = parseAGPSE(txtDat);
            // Si AGPSE no actualiza hace más de 75 minutos (comparando con huso horario -03:00), se conmuta a SHN
            if (lpDatos) {
                const fechaMed = lpDatos.ts ? new Date(lpDatos.ts) : parseFechaArgentina(lpDatos.fechaStr, lpDatos.horaStr);
                if (esAntiguo(fechaMed, 1.25)) {
                    console.log(`  ⚠️ AGPSE La Plata sin actualizar (${lpDatos.fechaStr} ${lpDatos.horaStr} - >75 min). Conmutando a SHN...`);
                    lpDatos = null;
                } else {
                    console.log(`  ✅ AGPSE La Plata: ${lpDatos.altura}m @ ${lpDatos.fechaStr} ${lpDatos.horaStr}`);
                }
            }
        } catch (e) { console.log("⚠️ Error La Plata AGPSE:", e.message); }

        // 2. Fuente Secundaria / Fallback activo: SHN Alturas Horarias (horario oficial con historial)
        if (!lpDatos) {
            try {
                console.log("  → Conmutando a SHN Alturas Horarias para La Plata...");
                lpDatos = await fetchSHN_AlturasHorarias('LPLA', 'La Plata');
                if (lpDatos && lpDatos.antiguo) lpDatos = null;
            } catch (e) {
                console.log("⚠️ Error La Plata SHN:", e.message);
            }
        }
        
        // 3. Fallback terciario: INA API a5 (Serie 3314) / GeoServer
        if (!lpDatos) {
            lpDatos = await fetchGeoServerINA("-35.1,-58.2,-34.5,-57.5", "La Plata", [3314]);
        }

        // 4. Fallback adicional: Prefectura Naval Argentina (PNA XML)
        if (!lpDatos) {
            lpDatos = await fetchPrefecturaPNA('La Plata', 'LA PLATA', 'DE LA PLATA');
        }

        // ---- VIENTO, CLIMA NÁUTICO Y TEMPERATURA DEL AGUA (OPEN-METEO) ----
        let viento = null;
        try {
            const rc = await fetch(urlClima, { signal: AbortSignal.timeout(10000) });
            const dc = await rc.json();
            const cur = dc.current || {};
            const velActual = cur.wind_speed_10m ?? dc.current_weather?.windspeed ?? null;
            const degActual = cur.wind_direction_10m ?? dc.current_weather?.winddirection ?? null;
            const dirActual = degActual !== null ? gradosACardinal(degActual) : '—';
            const tempAire  = cur.temperature_2m ?? dc.current_weather?.temperature ?? null;
            const rafagas   = cur.wind_gusts_10m !== undefined && cur.wind_gusts_10m !== null ? Math.round(cur.wind_gusts_10m) : null;
            const presion   = cur.pressure_msl !== undefined && cur.pressure_msl !== null ? Math.round(cur.pressure_msl) : null;
            const uvVal     = cur.uv_index !== undefined && cur.uv_index !== null ? parseFloat(cur.uv_index.toFixed(1)) : null;

            let uvNivel = null;
            if (uvVal !== null) {
                if (uvVal < 1) uvNivel = 'Nulo';
                else if (uvVal < 3) uvNivel = 'Bajo';
                else if (uvVal < 6) uvNivel = 'Moderado';
                else if (uvVal < 8) uvNivel = 'Alto';
                else if (uvVal < 11) uvNivel = 'Muy alto';
                else uvNivel = 'Extremo';
            }

            // Tendencia de presión (comparando con 3 hs atrás)
            let presionTendencia = null;
            const hPress = dc.hourly?.pressure_msl;
            if (presion !== null && Array.isArray(hPress) && hPress.length > 0 && hPress[0] !== null) {
                const diffP = presion - hPress[0];
                if (diffP >= 1.5) presionTendencia = 'subiendo';
                else if (diffP <= -1.5) presionTendencia = 'bajando';
                else presionTendencia = 'estable';
            }

            // Detección de rotación de viento en las próximas 12 horas (>= 60° de giro real)
            let rotacion = null;
            const hTimes = dc.hourly?.time || [];
            const hDirs  = dc.hourly?.wind_direction_10m || [];
            const hSpds  = dc.hourly?.wind_speed_10m || [];
            const hGusts = dc.hourly?.wind_gusts_10m || [];
            if (degActual !== null && hTimes.length > 3) {
                const diffAngulo = (a, b) => {
                    const d = Math.abs(a - b) % 360;
                    return d > 180 ? 360 - d : d;
                };
                // Índice 3 corresponde a la hora actual (porque past_hours=3)
                let cambio = null;
                for (let i = 4; i < hTimes.length; i++) {
                    const degF = hDirs[i];
                    if (degF === null || degF === undefined) continue;
                    if (diffAngulo(degActual, degF) >= 60) {
                        const nuevaDir = gradosACardinal(degF);
                        if (nuevaDir !== dirActual) {
                            const horaF = (hTimes[i].split('T')[1] || '').substring(0, 5);
                            const velF  = hSpds[i] !== null && hSpds[i] !== undefined ? Math.round(hSpds[i]) : null;
                            const rafF  = hGusts[i] !== null && hGusts[i] !== undefined ? Math.round(hGusts[i]) : null;
                            cambio = {
                                rota: true,
                                hora: horaF,
                                nuevaDireccion: nuevaDir,
                                velocidadEsperada: velF,
                                rafagasEsperadas: rafF,
                                texto: `Rota al ${nuevaDir} hacia las ${horaF} hs${velF ? ` (~${velF} km/h)` : ''}`
                            };
                            break;
                        }
                    }
                }
                rotacion = cambio || {
                    rota: false,
                    texto: `Se mantiene del ${dirActual} en las próximas 12 hs`
                };
            }

            // Temperatura superficial del agua (Río de la Plata - Open-Meteo Marine API)
            let temperaturaAgua = null;
            try {
                const rm = await fetch(urlAguaMarine, { signal: AbortSignal.timeout(8000) });
                if (rm.ok) {
                    const dm = await rm.json();
                    const sst = dm.current?.sea_surface_temperature;
                    if (sst !== null && sst !== undefined && !isNaN(parseFloat(sst))) {
                        temperaturaAgua = parseFloat(parseFloat(sst).toFixed(1));
                    }
                }
            } catch (e) { console.log("⚠️ Aviso temperatura del agua (Marine API):", e.message); }

            viento = {
                velocidad:        velActual,
                rafagas,
                direccion:        dirActual,
                grados:           degActual,
                rotacion,
                temperatura:      tempAire,
                presion,
                presionTendencia,
                uv:               uvVal,
                uvNivel,
                temperaturaAgua
            };
            console.log(`  ✅ Clima náutico La Plata: ${velActual} km/h ${dirActual}${rafagas ? ` (ráf. ${rafagas})` : ''} | ${presion ?? '-'} hPa | UV ${uvVal ?? '-'} | Agua ${temperaturaAgua ?? '-'}°C`);
        } catch (e) { console.log("⚠️ Error clima:", e.message); }

        // ---- PRONÓSTICO MAREOLÓGICO (API OFICIAL SHN) ----
        let pronostico = null;
        try {
            console.log("  → Consultando Pronóstico Mareológico SHN (api.shn.gob.ar/pronostico-mareologico/ultimo)...");
            const rpRes = await requestHttps(urlApiPronostico, 12000, {
                'Origin': 'https://www.hidro.gov.ar',
                'Referer': 'https://www.hidro.gov.ar/oceanografia/pronostico.asp',
                'Accept': 'application/json'
            });
            if (!rpRes.ok) throw new Error(`HTTP ${rpRes.status}`);
            const rpJson = await rpRes.json();
            const zonas = Array.isArray(rpJson?.zonas) ? rpJson.zonas : [];
            const zonaInterior = zonas.find(z => /interior/i.test(z?.zona || '')) || zonas[0];
            const puertosZona = Array.isArray(zonaInterior?.puertos) ? zonaInterior.puertos : [];

            const extraerExtremos = (regexPuerto) => {
                const p = puertosZona.find(x => regexPuerto.test(x?.puerto || ''));
                if (!p || !Array.isArray(p.valores)) return { pleamar: null, bajamar: null };
                const valido = v => v && v.altura && v.altura !== '---' && v.hora && v.hora !== '---' && v.fecha && v.fecha !== '---';
                const pPlea = p.valores.find(v => /PLEA/i.test(v?.extremo || '') && valido(v));
                const pBaja = p.valores.find(v => /BAJA/i.test(v?.extremo || '') && valido(v));
                return {
                    pleamar: pPlea ? { hora: pPlea.hora.trim(), altura: parseFloat(String(pPlea.altura).replace(',', '.')).toFixed(2), fecha: pPlea.fecha.trim().substring(0, 5) } : null,
                    bajamar: pBaja ? { hora: pBaja.hora.trim(), altura: parseFloat(String(pBaja.altura).replace(',', '.')).toFixed(2), fecha: pBaja.fecha.trim().substring(0, 5) } : null
                };
            };

            const lpExt = extraerExtremos(/LA\s+PLATA/i);
            const sfExt = extraerExtremos(/SAN\s+FERNANDO/i);
            if (lpExt.pleamar || lpExt.bajamar) {
                pronostico = {
                    pleamar: lpExt.pleamar,
                    bajamar: lpExt.bajamar,
                    sanfernando: (sfExt.pleamar || sfExt.bajamar) ? sfExt : null,
                    observacion: zonaInterior?.observacion || null,
                    correccion: zonaInterior?.correccion || null
                };
                console.log(`  ✅ Pronóstico Mareológico SHN La Plata: Pleamar ${lpExt.pleamar ? lpExt.pleamar.altura + 'm @ ' + lpExt.pleamar.hora : 'S/D'} | Bajamar ${lpExt.bajamar ? lpExt.bajamar.altura + 'm @ ' + lpExt.bajamar.hora : 'S/D'}`);
            }
        } catch (e) {
            console.log("  ⚠️ Error pronóstico mareológico SHN:", e.message);
            if (datosAnteriores?.pronostico) {
                pronostico = datosAnteriores.pronostico;
            }
        }

        // ---- 2. IGUAZÚ ----
        let igDatos = null;
        try {
            console.log("  → Fuente primaria AGPSE para Iguazú...");
            // Intentar HTTP primero con timeout acotado de 5s para conmutar rápido si AGPSE está bloqueado
            const resAgpse = await fetch(urlIguazu, { signal: AbortSignal.timeout(5000) })
                .catch(() => fetch("https://hidrografia2.agpse.gob.ar/histdat/PUERTO_IGUAZU.dat", { signal: AbortSignal.timeout(5000) }));
            if (resAgpse && resAgpse.ok) {
                const t = await resAgpse.text();
                igDatos = parseAGPSE(t);
            }
        } catch (e) { console.log("⚠️ Error Iguazú primario AGPSE:", e.message); }

        // Si AGPSE falló o el dato es antiguo (>24h), arbitrar entre Telemetría INA y Escala Prefectura (PNA)
        // Regla: La telemetría INA (Serie 36964, cadencia 30 min) tiene prioridad por defecto debido a su
        // menor período de actualización.
        // Excepción: Si Prefectura (PNA) informa una altura superior y más actualizada (o si la telemetría
        // automática está trabada/saturada), se le asigna prioridad a la altura de Prefectura.
        if (!igDatos || igDatos.antiguo) {
            let inaAuto = null;
            let pnaOficial = null;

            // 1. Telemetría automática INA (Serie 36964: RHN-SAT estación 7277, cada 30 min)
            try {
                console.log("  → Consultando telemetría automática INA para Iguazú (Serie 36964)...");
                inaAuto = await fetchINA_a5([36964], "Iguazú (Telemetría INA 30m)");
            } catch (e) { console.log("  ⚠️ Error telemetría INA 36964:", e.message); }

            // 2. Escala oficial de Prefectura (PNA) vía Serie 9 de INA (tabla alturas_prefe id 20)
            try {
                console.log("  → Consultando escala oficial PNA para Iguazú (Serie 9)...");
                pnaOficial = await fetchINA_a5([9], "Iguazú (Escala PNA Serie 9)");
            } catch (e) { console.log("  ⚠️ Error escala PNA Serie 9:", e.message); }

            // 3. Respaldo directo: Servicio XML oficial de Prefectura Naval Argentina (PNA)
            try {
                console.log("  → Consultando servicio XML de Prefectura (PNA) para Iguazú...");
                const pnaWeb = await fetchPrefecturaPNA('Puerto Iguazú', 'IGUAZU', 'IGUAZU');
                if (pnaWeb) {
                    if (!pnaOficial || (pnaWeb.ts || 0) >= (pnaOficial.ts || 0)) {
                        pnaOficial = pnaWeb;
                    }
                }
            } catch (e) { console.log("  ⚠️ Error Iguazú PNA XML:", e.message); }

            // 4. Arbitraje inteligente según la regla establecida
            if (inaAuto && pnaOficial) {
                const altINA = parseFloat(inaAuto.altura);
                const altPNA = parseFloat(pnaOficial.altura);
                const tsINA  = inaAuto.ts || 0;
                const tsPNA  = pnaOficial.ts || 0;

                const pnaEsSuperior      = !isNaN(altPNA) && !isNaN(altINA) && (altPNA > altINA);
                const pnaEsMasNueva      = tsPNA >= tsINA;
                const pnaReciente        = !pnaOficial.antiguo;
                const pnaDiferenciaMayor = pnaEsSuperior && (altPNA - altINA >= 0.5);

                if (inaAuto.trabado) {
                    console.log(`  🚨 Telemetría INA trabada/saturada en ${altINA}m. Se asigna prioridad a Prefectura (${altPNA}m @ ${pnaOficial.horaStr} hs).`);
                    igDatos = pnaOficial;
                } else if (pnaEsSuperior && (pnaEsMasNueva || inaAuto.antiguo)) {
                    console.log(`  🚨 PNA informa altura SUPERIOR (${altPNA}m @ ${pnaOficial.horaStr} hs) y MÁS ACTUALIZADA que telemetría INA (${altINA}m @ ${inaAuto.horaStr} hs). Se asigna prioridad a Prefectura.`);
                    igDatos = pnaOficial;
                } else if (pnaDiferenciaMayor && pnaReciente) {
                    console.log(`  🚨 PNA informa altura significativamente SUPERIOR (+${(altPNA - altINA).toFixed(2)}m: ${altPNA}m vs ${altINA}m) y vigente. Sensor automático posiblemente saturado/sumergido. Se asigna prioridad a Prefectura.`);
                    igDatos = pnaOficial;
                } else if (!inaAuto.antiguo) {
                    console.log(`  ✅ Telemetría INA priorizada por cadencia corta (30 min): ${altINA}m @ ${inaAuto.horaStr} hs (PNA informó ${altPNA}m @ ${pnaOficial.horaStr} hs).`);
                    igDatos = inaAuto;
                } else {
                    igDatos = pnaReciente ? pnaOficial : inaAuto;
                }
            } else if (inaAuto && !inaAuto.trabado && !inaAuto.antiguo) {
                console.log(`  ✅ Telemetría INA seleccionada: ${inaAuto.altura}m @ ${inaAuto.horaStr} hs.`);
                igDatos = inaAuto;
            } else if (pnaOficial) {
                console.log(`  ✅ Escala Prefectura (PNA) seleccionada: ${pnaOficial.altura}m @ ${pnaOficial.horaStr} hs.`);
                igDatos = pnaOficial;
            } else if (inaAuto) {
                igDatos = inaAuto;
            }
        }

        // ---- 3. CONCORDIA ----
        let coDatos = null;
        try {
            const r  = await fetch(urlConcordia, { signal: AbortSignal.timeout(10000) });
            if (!r.ok) throw new Error("HTTP error");
            const t  = (await r.text()).replace(/<[^>]*>?/gm, ' ').replace(/\s+/g, ' ');
            const idx = t.indexOf("Concordia");
            const blq = t.substring(idx, idx + 150);
            const mA  = blq.match(/(\d+[.,]\d{1,2})/);
            const mH  = blq.match(/(\d{2}:\d{2})/);
            const mF  = blq.match(/(\d{2}\/\d{2}\/\d{4})/);
            if (mA && mH && mF) {
                const altVal = parseFloat(mA[1].replace(',', '.'));
                const fechaMed = parseFechaArgentina(mF[1], mH[1]);
                const antiguo   = esAntiguo(fechaMed);
                if (!antiguo && !isNaN(altVal) && altVal > 0.5) {
                    coDatos = {
                        altura:   altVal.toFixed(2),
                        horaStr:  mH[1],
                        fechaStr: mF[1],
                        fuente:   "SRH",
                        antiguo:  false,
                        textoFB:  `${altVal.toFixed(2)}m (a las ${mH[1]} hs)`
                    };
                }
            }
        } catch (e) { console.log("⚠️ Error Concordia primario:", e.message); }

        if (!coDatos) {
            coDatos = await fetchPrefecturaPNA('Concordia', 'CONCORDIA', 'URUGUAY');
            if (coDatos && parseFloat(coDatos.altura) <= 0.5) coDatos = null;
        }
        if (!coDatos) {
            coDatos = await fetchGeoServerINA("-31.41,-58.03,-31.38,-57.99", "Concordia", [79]);
            if (coDatos && parseFloat(coDatos.altura) <= 0.5) coDatos = null;
        }

        // ---- 4. SAN JAVIER ----
        let sjDatos = await fetchPrefecturaPNA('San Javier', 'SAN JAVIER', 'URUGUAY');
        if (!sjDatos) {
            sjDatos = await fetchGeoServerINA("-27.95,-55.20,-27.80,-55.05", "San Javier", [65]);
        }

        // ---- 5. SANTO TOMÉ ----
        let stDatos = await fetchPrefecturaPNA('Santo Tomé', 'SANTO TOME', 'URUGUAY');
        if (!stDatos) {
            stDatos = await fetchGeoServerINA("-28.60,-56.10,-28.50,-55.95", "Santo Tomé", [68]);
        }

        // ---- 6. SALTO GRANDE (ARRIBA Y ABAJO) ----
        let sgArribaDatos = null;
        let sgAbajoDatos  = null;

        try {
            console.log("  → Fuente primaria CARU para Salto Grande Arriba y Abajo...");
            const rCARU = await fetch("http://190.0.152.194:8080/alturas/web/user/alturas", { signal: AbortSignal.timeout(10000) });
            if (rCARU.ok) {
                const tCARU = (await rCARU.text()).replace(/<[^>]*>?/gm, ' ').replace(/\s+/g, ' ');
                const mA = tCARU.match(/Salto Grande Aguas Arriba\s*(\d{2}\/\d{2}\/\d{4})\s*-\s*(\d{2}:\d{2})\s*(\d+[.,]\d{1,2})/i);
                const mB = tCARU.match(/Salto Grande Aguas Abajo\s*(\d{2}\/\d{2}\/\d{4})\s*-\s*(\d{2}:\d{2})\s*(\d+[.,]\d{1,2})/i);

                if (mA) {
                    const fechaMed = parseFechaArgentina(mA[1], mA[2]);
                    sgArribaDatos = {
                        altura:   mA[3].replace(',', '.'),
                        horaStr:  mA[2],
                        fechaStr: mA[1],
                        fuente:   "CARU",
                        antiguo:  esAntiguo(fechaMed),
                        textoFB:  `${mA[3].replace(',', '.')}m (a las ${mA[2]} hs)`
                    };
                }
                if (mB) {
                    const fechaMed = parseFechaArgentina(mB[1], mB[2]);
                    sgAbajoDatos = {
                        altura:   mB[3].replace(',', '.'),
                        horaStr:  mB[2],
                        fechaStr: mB[1],
                        fuente:   "CARU",
                        antiguo:  esAntiguo(fechaMed),
                        textoFB:  `${mB[3].replace(',', '.')}m (a las ${mB[2]} hs)`
                    };
                }
            }
        } catch (e) {
            console.log("⚠️ Error Salto Grande CARU primario:", e.message);
        }

        if (!sgArribaDatos) {
            sgArribaDatos = await fetchPrefecturaPNA('Salto Grande Arriba', 'SALTO GRANDE ARRIBA', 'URUGUAY');
        }
        if (!sgArribaDatos) {
            sgArribaDatos = await fetchGeoServerINA("-31.32,-57.98,-31.22,-57.88", "Salto Grande Arriba", [77]);
        }
        if (!sgAbajoDatos) {
            sgAbajoDatos = await fetchPrefecturaPNA('Salto Grande Abajo', 'SALTO GRANDE ABAJO', 'URUGUAY');
        }
        if (!sgAbajoDatos) {
            sgAbajoDatos  = await fetchGeoServerINA("-31.35,-57.98,-31.25,-57.88", "Salto Grande Abajo", [78]);
        }

        // ---- 7. SAN FERNANDO (SHN + FALLBACK PNA XML + INA) ----
        let sfDatos = null;
        try {
            console.log("  → Consultando SHN para San Fernando...");
            sfDatos = await fetchSHN_AlturasHorarias('SFER', 'San Fernando');
        } catch (e) {
            console.log("⚠️ Error San Fernando SHN:", e.message);
        }
        if (!sfDatos) {
            sfDatos = await fetchPrefecturaPNA('San Fernando', 'SAN FERNANDO', 'DELTA PARANA');
        }
        if (!sfDatos) {
            sfDatos = await fetchGeoServerINA("-34.50,-58.62,-34.38,-58.48", "San Fernando");
        }

        // ---- 8. ISLA MARTÍN GARCÍA / ATALAYA (SHN + FALLBACK INA) ----
        let mgDatos = null;
        try {
            console.log("  → Consultando SHN para Isla Martín García (MAGA)...");
            mgDatos = await fetchSHN_AlturasHorarias('MAGA', 'Isla Martín García');
            if (!mgDatos) {
                console.log("  → Conmutando a Atalaya (ATAL) como alternativa SHN...");
                mgDatos = await fetchSHN_AlturasHorarias('ATAL', 'Atalaya');
                if (mgDatos) mgDatos.fuente = "SHN (Atalaya)";
            }
        } catch (e) {
            console.log("⚠️ Error Isla Martín García / Atalaya SHN:", e.message);
        }
        if (!mgDatos) {
            mgDatos = await fetchGeoServerINA("-34.25,-58.32,-34.10,-58.18", "Isla Martín García");
            if (!mgDatos) {
                mgDatos = await fetchGeoServerINA("-35.08,-57.60,-34.94,-57.46", "Atalaya");
            }
        }

        // --- FUNCIÓN PARA CALCULAR TENDENCIA DE UN PUERTO ---
        function calcularTendencia(historico, alturaActual) {
            if (!historico || historico.length < 2 || alturaActual === undefined || alturaActual === null) {
                return { icono: '➡️', estado: 'estacionado', texto: 'Estacionado', diferencia: '0.00' };
            }
            const actual = parseFloat(alturaActual);
            let anterior = parseFloat(historico[historico.length - 2].altura);
            if (isNaN(actual) || isNaN(anterior)) {
                return { icono: '➡️', estado: 'estacionado', texto: 'Estacionado', diferencia: '0.00' };
            }
            const diff = actual - anterior;
            if (Math.abs(diff) < 0.01) {
                return { icono: '➡️', estado: 'estacionado', texto: 'Estacionado', diferencia: '0.00' };
            }
            const sign = diff > 0 ? '+' : '';
            const diffStr = `${sign}${diff.toFixed(2)}`;

            // Salvaguarda: si la diferencia excede un umbral físicamente anómalo para una hora (> 4.0m),
            // indica cambio de escala/estación o discrepancia entre fuentes dispares.
            if (Math.abs(diff) > 4.0) {
                return { icono: '⚠️', estado: 'discrepancia', texto: `Discrepancia de fuente (${diffStr}m)`, diferencia: diffStr };
            }

            if (diff > 0) {
                return { icono: '⬆️', estado: 'subiendo', texto: `Subiendo (${diffStr}m)`, diferencia: diffStr };
            } else {
                return { icono: '⬇️', estado: 'bajando', texto: `Bajando (${diffStr}m)`, diferencia: diffStr };
            }
        }

        // --- FUNCIÓN PARA PROCESAR EL HISTORIAL DE HASTA 48 REGISTROS ---
        function getHistorico(puertoKey, nuevoDato, subKey = null, minAlturaValida = -5.0) {
            let hist = [];
            if (subKey && datosAnteriores[puertoKey] && datosAnteriores[puertoKey][subKey]) {
                hist = datosAnteriores[puertoKey][subKey].historico || [];
            } else if (!subKey && datosAnteriores[puertoKey]) {
                hist = datosAnteriores[puertoKey].historico || [];
            }
            // Filtrar lecturas corruptas o inválidas del historial
            hist = hist.filter(h => h && !isNaN(parseFloat(h.altura)) && parseFloat(h.altura) > minAlturaValida);

            // Depuración de lecturas espurias en Iguazú:
            // Si la fuente activa es PNA (o hay lecturas oficiales de Prefectura), limpiar del historial
            // las lecturas repetitivas de 28.52m generadas mientras el sensor satelital estuvo trabado/saturado
            if (puertoKey === 'iguazu' && nuevoDato && nuevoDato.fuente === 'PNA') {
                hist = hist.filter(h => h.altura !== '28.52');
            }

            // Incorporar lote histórico si nuevoDato lo provee (ej. SHN o INA API a5)
            if (nuevoDato && Array.isArray(nuevoDato.historialLecturas)) {
                for (const l of nuevoDato.historialLecturas) {
                    if (l && !isNaN(parseFloat(l.altura)) && parseFloat(l.altura) > minAlturaValida) {
                        const yaExiste = hist.some(h => h.fechaStr === l.fechaStr && h.horaStr === l.horaStr);
                        if (!yaExiste) {
                            hist.push({
                                altura: l.altura,
                                fechaStr: l.fechaStr,
                                horaStr: l.horaStr
                            });
                        }
                    }
                }
            }

            if (nuevoDato && !nuevoDato.antiguo && parseFloat(nuevoDato.altura) > minAlturaValida) {
                const ultimo = hist.length > 0 ? hist[hist.length - 1] : null;
                // Evitamos sumar la medición si ya está guardada (misma fecha y hora)
                if (!ultimo || ultimo.fechaStr !== nuevoDato.fechaStr || ultimo.horaStr !== nuevoDato.horaStr) {
                    const yaExiste = hist.some(h => h.fechaStr === nuevoDato.fechaStr && h.horaStr === nuevoDato.horaStr);
                    if (!yaExiste) {
                        hist.push({
                            altura: nuevoDato.altura,
                            fechaStr: nuevoDato.fechaStr,
                            horaStr: nuevoDato.horaStr
                        });
                    }
                }
            }

            // Ordenar cronológicamente para garantizar consistencia tras backfills
            hist.sort((a, b) => {
                const [da, ma, ya] = a.fechaStr.split('/');
                const [ha, mina] = a.horaStr.split(':');
                const [db, mb, yb] = b.fechaStr.split('/');
                const [hb, minb] = b.horaStr.split(':');
                return new Date(+ya, +ma - 1, +da, +ha, +mina) - new Date(+yb, +mb - 1, +db, +hb, +minb);
            });

            // Retorna hasta los últimos 48 elementos para un historial de 48h
            return hist.slice(-48);
        }

        // ---- ASIGNACIÓN DE NIVELES DE ALERTA / EVACUACIÓN, HISTORIAL Y TENDENCIA ----
        if (lpDatos) { 
            lpDatos.alerta = 2.5; 
            lpDatos.evacuacion = 2.8; 
            lpDatos.historico = getHistorico('laplata', lpDatos);
            delete lpDatos.historialLecturas;
            lpDatos.tendencia = calcularTendencia(lpDatos.historico, lpDatos.altura);
        } else if (datosAnteriores.laplata) {
            lpDatos = datosAnteriores.laplata;
        }

        if (igDatos) { 
            igDatos.alerta = 25.0; 
            igDatos.evacuacion = 28.0; 
            igDatos.historico = getHistorico('iguazu', igDatos);
            delete igDatos.historialLecturas;
            igDatos.tendencia = calcularTendencia(igDatos.historico, igDatos.altura);
        } else if (datosAnteriores.iguazu) {
            igDatos = datosAnteriores.iguazu;
        }

        if (coDatos) { 
            coDatos.alerta = 11.0; 
            coDatos.evacuacion = 12.5; 
            coDatos.historico = getHistorico('concordia', coDatos, null, 0.5);
            delete coDatos.historialLecturas;
            coDatos.tendencia = calcularTendencia(coDatos.historico, coDatos.altura);
        } else if (datosAnteriores.concordia && parseFloat(datosAnteriores.concordia.altura) > 0.5) {
            coDatos = datosAnteriores.concordia;
            coDatos.historico = getHistorico('concordia', null, null, 0.5);
        }

        if (sjDatos) {
            sjDatos.alerta = 8.0;
            sjDatos.evacuacion = 10.0;
            sjDatos.historico = getHistorico('sanjavier', sjDatos);
            delete sjDatos.historialLecturas;
            sjDatos.tendencia = calcularTendencia(sjDatos.historico, sjDatos.altura);
        } else if (datosAnteriores.sanjavier) {
            sjDatos = datosAnteriores.sanjavier;
        }

        if (stDatos) {
            stDatos.alerta = 11.5;
            stDatos.evacuacion = 12.5;
            stDatos.historico = getHistorico('santotome', stDatos);
            delete stDatos.historialLecturas;
            stDatos.tendencia = calcularTendencia(stDatos.historico, stDatos.altura);
        } else if (datosAnteriores.santotome) {
            stDatos = datosAnteriores.santotome;
        }

        if (sgArribaDatos) {
            sgArribaDatos.alerta = 35.5;
            sgArribaDatos.evacuacion = 36.0;
            sgArribaDatos.historico = getHistorico('saltogrande', sgArribaDatos, 'arriba');
            delete sgArribaDatos.historialLecturas;
            sgArribaDatos.tendencia = calcularTendencia(sgArribaDatos.historico, sgArribaDatos.altura);
        } else if (datosAnteriores.saltogrande?.arriba) {
            sgArribaDatos = datosAnteriores.saltogrande.arriba;
        }

        if (sgAbajoDatos) {
            sgAbajoDatos.alerta = 17.3;
            sgAbajoDatos.evacuacion = 17.8;
            sgAbajoDatos.historico = getHistorico('saltogrande', sgAbajoDatos, 'abajo');
            delete sgAbajoDatos.historialLecturas;
            sgAbajoDatos.tendencia = calcularTendencia(sgAbajoDatos.historico, sgAbajoDatos.altura);
        } else if (datosAnteriores.saltogrande?.abajo) {
            sgAbajoDatos = datosAnteriores.saltogrande.abajo;
        }

        const sgDatosCombined = (sgArribaDatos || sgAbajoDatos) ? {
            arriba: sgArribaDatos,
            abajo:  sgAbajoDatos
        } : (datosAnteriores.saltogrande || null);

        if (sfDatos) {
            sfDatos.alerta = 2.8;
            sfDatos.evacuacion = 3.2;
            sfDatos.historico = getHistorico('sanfernando', sfDatos);
            delete sfDatos.historialLecturas;
            sfDatos.tendencia = calcularTendencia(sfDatos.historico, sfDatos.altura);
        } else if (datosAnteriores.sanfernando) {
            sfDatos = datosAnteriores.sanfernando;
        }

        if (mgDatos) {
            mgDatos.alerta = 2.3;
            mgDatos.evacuacion = 2.6;
            mgDatos.historico = getHistorico('martingarcia', mgDatos);
            delete mgDatos.historialLecturas;
            mgDatos.tendencia = calcularTendencia(mgDatos.historico, mgDatos.altura);
        } else if (datosAnteriores.martingarcia) {
            mgDatos = datosAnteriores.martingarcia;
        }

        // ---- 9. AVISOS, ALERTAS Y CESES OFICIALES SHN (AACRIOPLA.asp) ----
        console.log("\n[SHN] Consultando Avisos, Alertas y Ceses del Río de la Plata...");
        const avisoOficialSHN = await fetchSHN_AACRIOPLA(datosAnteriores);

        // ---- 10. REFERENCIAS INTERNAS DE CUENCAS (PNA XML CACHEADO) Y PRONÓSTICOS ----
        const entornoDelta = (await Promise.all([
            obtenerResumenPNA('Paranacito', 'PARANACITO', 'URUGUAY'),
            obtenerResumenPNA('Guazucito', 'GUAZUCITO', 'DELTA PARANA'),
            obtenerResumenPNA('Ibicuy', 'IBICUY', 'IBICUY')
        ])).filter(Boolean);

        const refUruguay = (await Promise.all([
            obtenerResumenPNA('El Soberbio', 'EL SOBERBIO', 'URUGUAY'),
            obtenerResumenPNA('Paso de los Libres', 'PASO DE LOS LIBRES', 'URUGUAY'),
            obtenerResumenPNA('Colón', 'COLON', 'URUGUAY'),
            obtenerResumenPNA('C. del Uruguay', 'CONCEPCION DEL URUGUAY', 'URUGUAY')
        ])).filter(Boolean);

        const refParana = (await Promise.all([
            obtenerResumenPNA('Andresito', 'ANDRESITO', 'IGUAZU'),
            obtenerResumenPNA('Corrientes', 'CORRIENTES', 'PARANA'),
            obtenerResumenPNA('Rosario', 'ROSARIO', 'PARANA')
        ])).filter(Boolean);

        const referenciasCuenca = {
            uruguay: refUruguay.length > 0 ? refUruguay : (datosAnteriores.referenciasCuenca?.uruguay || []),
            parana:  refParana.length > 0 ? refParana : (datosAnteriores.referenciasCuenca?.parana || [])
        };

        console.log("\n[INA] Obteniendo Pronósticos Hidrológicos Oficiales del INA...");
        const pronosticosINA = await fetchPronosticosINA(datosAnteriores);
        const pronosticoSudestada = calcularPronosticoSudestada(lpDatos, pronostico, viento, avisoOficialSHN);
        const pronosticoBrazoChico = calcularPronosticoBrazoChico(lpDatos, mgDatos, viento, pronostico, avisoOficialSHN, coDatos, entornoDelta);
        if (pronosticoBrazoChico) {
            console.log(`  ✅ Pronóstico Arroyo Brazo Chico (+6h): ${pronosticoBrazoChico.etiquetaRiesgo} — ${pronosticoBrazoChico.proximaTendencia.titulo}`);
        }

        // ---- GENERAR data.json PARA EL SITIO WEB ----
        const dataJson = {
            schemaVersion: "1.0.0",
            fechaReporte,
            generadoEn: ahora.toISOString(),
            laplata:     lpDatos,
            viento,
            pronostico,
            avisoOficialSHN,
            pronosticoSudestada,
            pronosticoBrazoChico,
            referenciasCuenca,
            pronosticosINA,
            iguazu:      igDatos,
            sanjavier:   sjDatos,
            santotome:   stDatos,
            sanfernando: sfDatos,
            martingarcia: mgDatos,
            concordia:   coDatos,
            saltogrande: sgDatosCombined
        };

        await publicarDataJson(dataJson);

    } catch (e) {
        console.error("Error fatal:", e.message);
    }
}

obtenerDatos();
