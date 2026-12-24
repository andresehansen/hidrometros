#!/usr/bin/env python3
"""
Genera los archivos MP3 de locución en español argentino (voz masculina neural)
para cada pantalla del canal Info Río y Clima (canal.html).
"""
import asyncio
import json
import math
import os
import re
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

DATA_PATH = Path("data.json")
OUT_DIR = Path("audio_out")
LAT, LON = -34.8339, -57.8803
VP_LAT, VP_LON = -33.72, -58.65
VOICE = "es-AR-TomasNeural"
RATE = "-3%"

DIRS = ["norte", "noreste", "este", "sudeste", "sur", "sudoeste", "oeste", "noroeste"]
MESES = [
    "enero", "febrero", "marzo", "abril", "mayo", "junio",
    "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre",
]
DIAS = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"]


def fmt(n):
    try:
        return f"{float(n):.2f}".replace(".", ",")
    except Exception:
        return str(n)


def lim(s):
    s = s or ""
    s = re.sub(r"\s*\(.*?\)", "", s)
    s = re.sub(r"\bhs\b", "horas", s)
    s = re.sub(r"[^\w\s.,:;%°\-áéíóúÁÉÍÓÚñÑüÜ]", "", s)
    return re.sub(r"\s+", " ", s).strip()


def dir8(deg):
    try:
        return DIRS[round(float(deg) / 45) % 8]
    except Exception:
        return "variable"


def fl(iso):
    try:
        dt = datetime.strptime(iso[:10], "%Y-%m-%d")
        return f"{dt.day} de {MESES[dt.month - 1]}"
    except Exception:
        return iso


def dia_nombre(iso, idx):
    if idx == 0:
        return "Hoy"
    if idx == 1:
        return "Mañana"
    try:
        dt = datetime.strptime(iso[:10], "%Y-%m-%d")
        return DIAS[dt.weekday()]
    except Exception:
        return iso


def wmo_desc(c):
    c = int(c or 0)
    if c == 0:
        return "despejado"
    if c <= 2:
        return "parcialmente nublado"
    if c == 3:
        return "nublado"
    if c <= 48:
        return "con niebla"
    if c <= 57:
        return "con llovizna"
    if c <= 67:
        return "con lluvia"
    if c <= 77:
        return "con nevadas"
    if c <= 82:
        return "con chubascos"
    if c <= 86:
        return "con nevadas"
    return "con tormentas"


def estado(e):
    try:
        a = float(e.get("altura", 0))
    except Exception:
        a = 0.0
    ev = e.get("evacuacion")
    al = e.get("alerta")
    if ev and a >= float(ev):
        return ("evac", "de evacuación")
    if al and a >= float(al):
        return ("alerta", "de alerta")
    return ("ok", "normal")


def voz_estacion(nombre, e):
    tend = (e.get("tendencia") or {}).get("estado") or "sin tendencia"
    est_txt = estado(e)[1]
    extra = " Dato con retraso." if e.get("antiguo") else ""
    return f"{nombre.replace('·', ',')}: {fmt(e.get('altura', 0))} metros, {tend}. Nivel {est_txt}.{extra}"


def fetch_weather(lat, lon):
    url = (
        f"https://api.open-meteo.com/v1/forecast?latitude={lat}&longitude={lon}"
        "&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,wind_direction_10m"
        "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,wind_speed_10m_max"
        "&timezone=America%2FArgentina%2FBuenos_Aires&forecast_days=3"
    )
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "InfoRioTV/1.0"})
        with urllib.request.urlopen(req, timeout=15) as r:
            return json.loads(r.read().decode("utf-8"))
    except Exception as ex:
        print(f"⚠️ No se pudo obtener clima ({lat},{lon}): {ex}")
        return None


def build_scripts(D, W, W2):
    scripts = {}
    all_est = []

    def grp(slide_id, items, intro):
        valid = [(n, e) for n, e in items if e]
        all_est.extend(valid)
        if valid:
            scripts[slide_id] = intro + " " + " ".join(voz_estacion(n, e) for n, e in valid)

    sg = D.get("saltogrande") or {}
    grp("riodelaplata", [
        ("La Plata", D.get("laplata")),
        ("San Fernando", D.get("sanfernando")),
        ("Martín García", D.get("martingarcia")),
    ], "Río de la Plata.")
    grp("uruguay", [
        ("Salto Grande, embalse", sg.get("arriba")),
        ("Salto Grande, restitución", sg.get("abajo")),
        ("Concordia", D.get("concordia")),
        ("Santo Tomé", D.get("santotome")),
    ], "Río Uruguay.")
    grp("iguazu", [
        ("Puerto Iguazú", D.get("iguazu")),
        ("San Javier", D.get("sanjavier")),
    ], "Ríos Iguazú y Paraná.")

    # Portada
    sd = D.get("pronosticoSudestada")
    lp = D.get("laplata") or {}
    cur = (W or {}).get("current")
    viento = D.get("viento") or {}
    tem = round(cur["temperature_2m"]) if cur else round(float(viento.get("temperatura") or 0))
    vel = round(cur["wind_speed_10m"]) if cur else round(float(viento.get("velocidad") or 0))
    dw = dir8(cur["wind_direction_10m"]) if cur else lim(viento.get("direccion")).lower()
    m_hr = re.search(r"\d{1,2}:\d{2}", D.get("fechaReporte") or "")
    hr = m_hr.group(0) if m_hr else ""
    lp_tend = (lp.get("tendencia") or {}).get("estado") or "estacionado"
    sd_txt = (lim(sd.get("titulo")) + ". ") if sd else ""
    scripts["portada"] = (
        f"Reporte fluvial, actualizado a las {hr} horas. {sd_txt}"
        f"En La Plata el río marca {fmt(lp.get('altura', 0))} metros y está {lp_tend}. "
        f"Temperatura de {tem} grados, viento del {dw} a {vel} kilómetros por hora."
    )

    # Alertas
    bad = [(n, e) for n, e in all_est if estado(e)[0] != "ok"]
    if bad:
        scripts["alertas"] = "Atención. " + " ".join(voz_estacion(n, e) for n, e in bad[:4])

    # Mareas
    P = D.get("pronostico") or {}
    if P.get("pleamar") or sd:
        parts = ["Pronóstico de mareas para La Plata."]
        if P.get("pleamar"):
            pl = P["pleamar"]
            parts.append(f"Pleamar a las {pl.get('hora', '')}, con {fmt(pl.get('altura', 0))} metros.")
        if P.get("bajamar"):
            bj = P["bajamar"]
            parts.append(f"Bajamar a las {bj.get('hora', '')}, con {fmt(bj.get('altura', 0))} metros.")
        if sd:
            parts.append(lim(sd.get("titulo")) + ".")
        scripts["mareas"] = " ".join(parts)

    # Clima
    def build_clima(slide_id, nom, w):
        if not w or not w.get("current") or not w.get("daily"):
            return
        c = w["current"]
        d = w["daily"]
        t = round(c["temperature_2m"])
        ds = wmo_desc(c["weather_code"])
        v = round(c["wind_speed_10m"])
        dd = dir8(c["wind_direction_10m"])
        dias_txt = []
        for k, f in enumerate(d.get("time") or []):
            mx = round(d["temperature_2m_max"][k])
            mn = round(d["temperature_2m_min"][k])
            ll = d["precipitation_probability_max"][k]
            ll = 0 if ll is None else round(ll)
            vm = round(d["wind_speed_10m_max"][k])
            dias_txt.append(
                f"{dia_nombre(f, k)}: máxima de {mx}, mínima de {mn}, "
                f"probabilidad de lluvia {ll} por ciento, viento de hasta {vm} kilómetros por hora."
            )
        scripts[slide_id] = (
            f"Clima en {nom}. Ahora {t} grados, {ds}, viento del {dd} a {v} kilómetros por hora. "
            + " ".join(dias_txt)
        )

    build_clima("clima_lp", "La Plata", W)
    build_clima("clima_vp", "Villa Paranacito", W2)

    # INA
    ina_est = ((D.get("pronosticosINA") or {}).get("estaciones") or {})
    es = [x for x in ina_est.values() if x.get("proyecciones")]
    if es:
        ina_parts = []
        for x in es:
            proys = x["proyecciones"]
            a, z = proys[0], proys[-1]
            ina_parts.append(
                f"{x.get('nombre', '')}, {x.get('tendencia', '')}: "
                f"se espera {fmt(a.get('esperado', 0))} metros el {fl(a.get('fechaIso', ''))} "
                f"y {fmt(z.get('esperado', 0))} metros el {fl(z.get('fechaIso', ''))}."
            )
        scripts["ina"] = "Pronóstico del Instituto Nacional del Agua. " + " ".join(ina_parts)

    return scripts


async def synth_edge(text, out_path):
    import edge_tts
    comm = edge_tts.Communicate(text, voice=VOICE, rate=RATE)
    await comm.save(str(out_path))


def synth_gtts(text, out_path):
    from gtts import gTTS
    tts = gTTS(text=text, lang="es", tld="com.ar")
    tts.save(str(out_path))


async def main():
    if not DATA_PATH.exists():
        print("❌ No existe data.json")
        sys.exit(1)

    D = json.loads(DATA_PATH.read_text(encoding="utf-8"))
    W = fetch_weather(LAT, LON)
    W2 = fetch_weather(VP_LAT, VP_LON)
    scripts = build_scripts(D, W, W2)

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    slides_ok = {}
    used_voice = VOICE

    for sid, text in scripts.items():
        mp3_path = OUT_DIR / f"{sid}.mp3"
        ok = False
        try:
            await synth_edge(text, mp3_path)
            if mp3_path.exists() and mp3_path.stat().st_size > 1000:
                ok = True
                print(f"✅ [edge-tts] {sid}.mp3 ({mp3_path.stat().st_size} bytes)")
        except Exception as ex:
            print(f"⚠️ edge-tts falló en {sid}: {ex}")

        if not ok:
            try:
                synth_gtts(text, mp3_path)
                if mp3_path.exists() and mp3_path.stat().st_size > 1000:
                    ok = True
                    used_voice = "gTTS-es-AR"
                    print(f"✅ [gTTS] {sid}.mp3 ({mp3_path.stat().st_size} bytes)")
            except Exception as ex:
                print(f"❌ gTTS también falló en {sid}: {ex}")

        if ok:
            slides_ok[sid] = f"{sid}.mp3"

    manifest = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "fechaReporte": D.get("fechaReporte", ""),
        "voice": used_voice,
        "slides": slides_ok,
    }
    (OUT_DIR / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(f"🎙️ Manifest generado con {len(slides_ok)} audios.")


if __name__ == "__main__":
    asyncio.run(main())
