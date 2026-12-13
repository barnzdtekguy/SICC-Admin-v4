#!/usr/bin/env python3
"""Extract the Project 3000 Word tables as reviewable roster JSON."""

import json
import re
import sys
import zipfile
import xml.etree.ElementTree as ET

NS = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}


def clean_text(element):
    parts = []
    for node in element.iter():
        name = node.tag.rsplit("}", 1)[-1]
        if name == "t" and node.text:
            parts.append(node.text)
        elif name in {"br", "tab"}:
            parts.append(" ")
    return re.sub(r"\s+", " ", "".join(parts)).strip()


def phone_digits(value):
    return re.sub(r"\D", "", value)


def normalize_phone(value):
    digits = phone_digits(value)
    if digits.startswith("00"):
        digits = digits[2:]
    if digits.startswith("0") and len(digits) == 11:
        digits = "234" + digits[1:]
    if digits.startswith("234") and len(digits) == 13:
        return "+" + digits
    return None


def extract(path):
    with zipfile.ZipFile(path) as document:
        root = ET.fromstring(document.read("word/document.xml"))

    body = root.find("w:body", NS)
    teams = []
    preceding_text = ""
    for child in list(body):
        element_type = child.tag.rsplit("}", 1)[-1]
        if element_type == "p":
            text = clean_text(child)
            if text:
                preceding_text = text
            continue
        if element_type != "tbl":
            continue

        match = re.match(r"^\s*(\d+)\.\s*Team\s+(.+?)\s*$", preceding_text, re.I)
        if not match:
            raise ValueError(f"Could not identify team heading before table {len(teams) + 1}")
        table_number, team_name = int(match.group(1)), match.group(2).strip()
        rows = []
        for row in child.findall("./w:tr", NS):
            cells = [clean_text(cell) for cell in row.findall("./w:tc", NS)]
            if any(cells):
                rows.append(cells)
        if not rows:
            raise ValueError(f"Team table {table_number} has no rows")

        entries = []
        for row_index, cells in enumerate(rows[1:], start=2):
            cells = (cells + [""] * 5)[:5]
            serial = re.match(r"^\s*(\d+)", cells[0])
            if not serial:
                if any(cells[1:]):
                    raise ValueError(f"Unnumbered roster row in team table {table_number}, row {row_index}")
                continue
            name, raw_phone = cells[2].strip(), cells[3].strip()
            normalized_phone = normalize_phone(raw_phone) if raw_phone else None
            reasons = []
            if not name or len(name) > 160:
                reasons.append("missing_or_invalid_name")
            if raw_phone and not normalized_phone:
                reasons.append("invalid_phone")
            entries.append({
                "source_key": f"{table_number}:{serial.group(1)}",
                "serial": int(serial.group(1)),
                "name": name,
                "prefix": cells[1].strip() or None,
                "phone": raw_phone or None,
                "phone_login": normalized_phone,
                "role": "leader" if not entries else "member",
                "review_reasons": reasons,
            })
        if not entries:
            raise ValueError(f"Team table {table_number} has no roster entries")
        teams.append({
            "source_key": str(table_number),
            "name": team_name,
            "entries": entries,
        })
        preceding_text = ""

    if not teams:
        raise ValueError("No team tables were found")

    phone_entries = {}
    name_entries = {}
    for team in teams:
        for entry in team["entries"]:
            if entry["phone_login"]:
                phone_entries.setdefault(entry["phone_login"], []).append(entry)
            normalized_name = re.sub(r"\s+", " ", entry["name"].casefold()).strip()
            name_entries.setdefault((team["source_key"], normalized_name), []).append(entry)

    for duplicates in phone_entries.values():
        if len(duplicates) > 1:
            for entry in duplicates:
                entry["review_reasons"].append("duplicate_phone")
    for duplicates in name_entries.values():
        if len(duplicates) > 1:
            for entry in duplicates:
                entry["review_reasons"].append("duplicate_name_in_team")

    for team in teams:
        for entry in team["entries"]:
            entry["review_status"] = "review" if entry["review_reasons"] else "ready"
    return teams


def main():
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python read-red-roster.py <approved.docx>")
    try:
        print(json.dumps(extract(sys.argv[1]), ensure_ascii=False))
    except (OSError, zipfile.BadZipFile, ET.ParseError, ValueError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1) from error


if __name__ == "__main__":
    main()
