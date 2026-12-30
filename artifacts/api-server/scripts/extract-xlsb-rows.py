"""엑셀 바이너리 통합 문서(.xlsb)를 행 단위로 읽는다(2026-11-24, 품목 추출률).

출력 형식은 extract-xls-rows.py와 같다:
[{name, hidden, hiddenCols:[열번호], rows:[{r, hidden, cells:[[열번호, 글]]}]}]
pyxlsb는 숨김 시트/행/열 정보를 주지 않으므로 숨김 정보는 비워 둔다.
"""
import json
import sys

from pyxlsb import open_workbook

MAX_ROWS = 200_000

out = []
with open_workbook(sys.argv[1]) as book:
    for name in book.sheets:
        rows = []
        with book.get_sheet(name) as sheet:
            for row in sheet.rows(sparse=True):
                cells = []
                r = None
                for cell in row:
                    if cell is None:
                        continue
                    r = cell.r
                    value = cell.v
                    if value is None or value == "":
                        continue
                    if isinstance(value, float) and value.is_integer():
                        value = int(value)
                    text = str(value).strip()
                    if text:
                        cells.append([cell.c + 1, text])
                if cells and r is not None:
                    rows.append({"r": r + 1, "hidden": False, "cells": cells})
                if len(rows) >= MAX_ROWS:
                    break
        out.append({"name": name, "hidden": False, "hiddenCols": [], "rows": rows})
print(json.dumps(out, ensure_ascii=False))
