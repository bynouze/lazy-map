"""Génération des profils BRouter « paresseux ».

Le principe du twist : à dénivelé égal, mieux vaut une longue descente douce
(où l'on roule vite sans pédaler) qu'une descente raide (où l'on freine)
suivie de plat (où l'on pédale). On le traduit dans les paramètres
d'élévation de BRouter :

- ``uphillcost``     : coût par mètre de dénivelé positif → on évite de grimper
                       (ce qu'on évite de monter, on n'aura pas à le descendre
                       raide de l'autre côté) ;
- ``downhillcutoff`` : pente (en %) en dessous de laquelle une descente ne
                       coûte rien → les descentes douces, où l'on roule sans
                       freiner, deviennent « gratuites » et donc privilégiées ;
- ``downhillcost``   : coût par mètre de dénivelé négatif au-delà de ce seuil
                       → les descentes raides (freinage, énergie perdue) sont
                       pénalisées.

Les profils générés sont écrits dans le volume partagé avec le serveur
BRouter, qui les recharge à chaque requête.
"""
from __future__ import annotations

import os
import re
from pathlib import Path

PROFILES_DIR = Path(os.environ.get("PROFILES_DIR", "/profiles"))

# type de vélo (UI) → profil officiel BRouter de base
BASE_PROFILES = {
    "route": "fastbike",
    "vtc": "trekking",
    "gravel": "gravel",
}

# Coûts d'élévation : (valeur d'origine du profil officiel BRouter 1.7.9,
# cible à paresse maximale). Pour gravel, l'origine est la branche officielle
# consider_elevation=true et les cibles sont plus hautes car ses coûts de
# surface, d'une plus grande magnitude, dominent sinon le choix.
_ELEVATION_RANGES = {
    "route": {"uphillcost": (0, 180), "downhillcost": (60, 90)},
    "vtc": {"uphillcost": (0, 180), "downhillcost": (60, 90)},
    "gravel": {"uphillcost": (80, 300), "downhillcost": (40, 120)},
}

_MIN_DOWNHILLCUTOFF = 1.5
_MAX_DOWNHILLCUTOFF = 4.5


def lazy_params(bike: str, laziness: int) -> dict[str, str]:
    """Paramètres d'élévation pour un niveau de paresse entre 0 et 100."""
    f = max(0, min(100, laziness)) / 100.0
    ranges = _ELEVATION_RANGES[bike]
    up_base, up_max = ranges["uphillcost"]
    down_base, down_max = ranges["downhillcost"]
    uphill = round(up_base + (up_max - up_base) * f)
    downhill = round(down_base + (down_max - down_base) * f)
    cutoff = _MIN_DOWNHILLCUTOFF + (_MAX_DOWNHILLCUTOFF - _MIN_DOWNHILLCUTOFF) * f
    return {
        "consider_elevation": "true",
        "uphillcost": str(uphill),
        "uphillcutoff": "1.5",
        "downhillcost": str(downhill),
        "downhillcutoff": f"{cutoff:.1f}",
    }


def _set_annotated_param(text: str, name: str, value: str) -> str:
    """Remplace la valeur d'une ligne ``assign <name> ... # %<name>% | ...``.

    C'est le mécanisme officiel de paramétrage des profils BRouter (les
    mêmes annotations que celles utilisées par brouter-web).
    """
    pattern = re.compile(
        rf"^(assign\s+{re.escape(name)}\s*=?\s*)\S+(\s*#\s*%{re.escape(name)}%.*)$",
        re.MULTILINE,
    )
    new_text, count = pattern.subn(lambda m: f"{m.group(1)}{value}{m.group(2)}", text, count=1)
    if count == 0:
        raise ValueError(f"paramètre annoté %{name}% introuvable dans le profil de base")
    return new_text


# Dans gravel.brf les coûts d'élévation sont des expressions « switch
# consider_elevation ... » du contexte way ; on les remplace par nos valeurs.
_GRAVEL_ELEV_RE = re.compile(
    r"^assign\s+(downhillcost|downhillcutoff|uphillcost|uphillcutoff)\s+"
    r"switch\s+(?:and\s+not\s+)?consider_elevation.*$",
    re.MULTILINE,
)


def build_profile_text(base_text: str, bike: str, laziness: int) -> str:
    """Construit le texte d'un profil paresseux à partir d'un profil de base."""
    params = lazy_params(bike, laziness)
    if bike == "gravel":
        text, count = _GRAVEL_ELEV_RE.subn(
            lambda m: f"assign {m.group(1)} = {params[m.group(1)]}", base_text
        )
        if count != 4:
            raise ValueError(
                f"profil gravel inattendu : {count} ligne(s) d'élévation trouvée(s) au lieu de 4"
            )
        # Les ajustements « bad_when_steep » qui suivent restent actifs :
        # ils durcissent encore les pentes sur les surfaces fragiles.
        return text
    text = base_text
    for name in ("consider_elevation", "uphillcost", "uphillcutoff", "downhillcost", "downhillcutoff"):
        text = _set_annotated_param(text, name, params[name])
    return text


def ensure_profile(bike: str, laziness: int) -> str:
    """Crée le profil si nécessaire et retourne son nom BRouter."""
    if bike not in BASE_PROFILES:
        raise ValueError(f"type de vélo inconnu : {bike}")
    laziness = max(0, min(100, int(laziness)))
    base = BASE_PROFILES[bike]
    if laziness == 0:
        # Paresse nulle = itinéraire classique : profil officiel tel quel.
        return base

    base_file = PROFILES_DIR / f"{base}.brf"
    if not base_file.exists():
        raise FileNotFoundError(
            f"profil de base {base}.brf introuvable — le conteneur BRouter "
            "n'a probablement pas fini de s'initialiser"
        )
    name = f"lazy_{bike}_{laziness}"
    target = PROFILES_DIR / f"{name}.brf"
    text = build_profile_text(base_file.read_text(encoding="utf-8"), bike, laziness)
    # Réécrit seulement si le contenu diffère (le volume est persistant et
    # les règles de génération peuvent évoluer d'une version à l'autre).
    if not target.exists() or target.read_text(encoding="utf-8") != text:
        target.write_text(text, encoding="utf-8")
    return name
