import json
import struct
import sys

# 2026-12-30: xlrd는 이상한 수식·레코드를 만나면 "*** formula ..." / "WARNING *** ..." 경고를 표준출력(stdout)에
# 찍는다. 이 스크립트는 결과 JSON도 stdout으로 내보내므로 경고가 앞에 섞이면 JSON 해석이 실패해 그 내역서
# 전체가 검색에서 빠졌다. 읽는 동안 stdout을 stderr로 돌리고, 결과 JSON만 원래 stdout에 쓴다.
_real_stdout = sys.stdout
sys.stdout = sys.stderr

import xlrd
import xlrd.book

# 장애 대응(2026-10-13 로그 확인): 나라장터 공내역서 .xls 중 상당수가 외부 통합문서
# 참조(SUPBOOK 레코드)의 시트 이름이 깨진 UTF-16으로 저장돼 있어, xlrd가
# 워크북을 여는 단계(parse_globals)에서 UnicodeDecodeError로 통째로 실패했다
# (예: "드림로~원당대로간 가로등 공내역서.xls", 하루에도 여러 건). SUPBOOK은
# 다른 파일을 가리키는 수식 참조 정보일 뿐 셀 본문과 무관하다 — xlrd도 같은
# 레코드의 struct.error는 이미 무시하고 넘어간다. 디코딩 실패도 같은 방식으로
# 무시해서 본문 셀은 정상적으로 추출되게 한다. (handle_supbook은 맨 앞에서
# _supbook_types에 자리를 먼저 만들고 카운트를 올리므로, 중간에 빠져나와도
# 이후 EXTERNSHEET 처리의 인덱스가 어긋나지 않는다.)
_original_handle_supbook = xlrd.book.Book.handle_supbook


def _tolerant_handle_supbook(self, data):
    try:
        _original_handle_supbook(self, data)
    except (UnicodeDecodeError, struct.error, IndexError):
        pass


xlrd.book.Book.handle_supbook = _tolerant_handle_supbook

# 2026-12-30: 이름 정의(예: '관급1')가 자기 자신을 돌려 가리키면 xlrd가 "Excessive indirect references"로 파일
# 전체를 포기한다. 이름 정의의 계산값은 쓰지 않으므로 그 이름만 건너뛴다.
_original_evaluate_name = getattr(xlrd.book, "evaluate_name_formula", None)


def _tolerant_evaluate_name(book, nobj, *args, **kwargs):
    try:
        return _original_evaluate_name(book, nobj, *args, **kwargs)
    except Exception:
        nobj.evaluated = 1
        return None


if _original_evaluate_name is not None:
    xlrd.book.evaluate_name_formula = _tolerant_evaluate_name

workbook = xlrd.open_workbook(sys.argv[1], on_demand=True, logfile=sys.stderr)
rows = []
for sheet in workbook.sheets():
    for row_index in range(sheet.nrows):
        cells = []
        for column_index in range(sheet.ncols):
            value = sheet.cell_value(row_index, column_index)
            if value == "":
                continue
            if isinstance(value, float) and value.is_integer():
                value = int(value)
            address = f"R{row_index + 1}C{column_index + 1}"
            cells.append({"address": address, "text": str(value)})
        if not cells:
            continue
        context = " | ".join(f"{cell['address']}={cell['text']}" for cell in cells)
        for cell in cells:
            rows.append({
                "text": cell["text"],
                "itemContext": context,
                "sheet": sheet.name,
                "page": None,
                "location": f"{sheet.name}!{cell['address']}",
            })
_real_stdout.write(json.dumps(rows, ensure_ascii=False))
_real_stdout.flush()
