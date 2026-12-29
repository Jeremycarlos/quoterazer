"""Render and check the offline QuoteRazor T3.2 Golden Dataset."""

import argparse
from collections import Counter
from dataclasses import dataclass
from functools import lru_cache
import json
import math
import os
from pathlib import Path
from random import Random
import re
import subprocess
import unicodedata

from jsonschema import Draft202012Validator
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont


ROOT = Path(__file__).resolve().parents[1]
DATASET = ROOT / "eval/dataset"
FONT_DIR = Path("/System/Library/Fonts")
PAGE_SIZE = (940, 1176)
PHOTO_SIZE = (1080, 1340)
JPEG_QUALITY = 82

ICE, BBA, EV = "mainstream_ice", "luxury_bba", "new_energy_ev"
CLEAN, SKEW, HAND = "clean_print", "skew_glare_shadow", "handwritten_addon"
KIND_LABEL = {CLEAN: "清晰打印", SKEW: "歪斜反光", HAND: "手写加项"}
STAGE_LABEL = {"minor": "小保养", "major": "大保养", "ev_regular": "纯电常规保养"}
CHECKED_VERDICTS = {"suggest_cut", "negotiate_or_diy"}
TAGS = {
    "suggest_cut": "建议删减",
    "negotiate_or_diy": "可议价 / 建议自购",
    "verify_evidence": "需索证核实",
    "standard_keep": "手册常规",
}
CLEANING_IDS = {"engine_internal_flush", "throttle_clean", "engine_carbon_clean", "catalytic_clean"}
WARRANTY_TIP = "分别核对法定三包与商业三电终身质保。查阅适用协议的回店周期、必做项目和凭证要求。"


def read(path):
    return json.loads((ROOT / path).read_text(encoding="utf-8"))


BENCHMARKS = read("data/benchmarks.json")
STANDARDS = {item["standardId"]: item for item in BENCHMARKS["items"]}
REGULATIONS = read("data/regulations.json")
LAW_CODES = REGULATIONS["whitelistLawCodes"]


def rebuttal_card(category, topic=""):
    # Each selector must match exactly one card, including within the shared parts category.
    card, = (
        card for card in REGULATIONS["standaloneRebuttals"]
        if card["cat"] == category and topic in card["advisorClaim"]
    )
    return card


REBUTTALS = {
    "clean": rebuttal_card("clean"),
    "brake_fluid": rebuttal_card("parts", "刹车油"),
    "spark_plug": rebuttal_card("parts", "火花塞"),
    "ev_deep_diagnostic": rebuttal_card("ev"),
}
WARRANTY, REPAIR, CLEANING = LAW_CODES
SCHEMA = read("docs/audit.schema.json")
# The T3.2 Golden Dataset is frozen at promptVersion v1.0 / kbVersion 2026.12-v1 so
# live KB alias/prompt upgrades do not invalidate offline baseline fixtures.
VERSIONS = {"schemaVersion": SCHEMA["version"], "promptVersion": "v1.0", "kbVersion": "2026.12-v1"}


@dataclass(frozen=True)
class Line:
    standard: str | None
    name: str
    price: int
    qty: int = 1
    old_price: int | None = None
    handwritten: bool = False
    reason: str = ""


@dataclass(frozen=True)
class Case:
    slug: str
    model: str
    tier: str
    mileage: int
    age: float
    dealer: str
    scenario: str
    lines: tuple[Line, ...]
    diagnostic: str = ""
    note: str = ""
    markup: str = ""

    @property
    def stage(self):
        if self.mileage >= 40_000 or self.age >= 3:
            return "major"
        return "ev_regular" if self.tier == EV else "minor"


CASES = (
    Case("corolla_minor_clean", "丰田卡罗拉 1.2T", ICE, 20_000, 1.5, "沪湾丰禾汽车服务中心", "清洗连环套", (
        Line("oil_filter_service", "原厂 0W-20 全合成机油+机滤（含工时）", 480),
        Line("engine_internal_flush", "发动机内部深度清洗套餐", 520),
        Line("throttle_clean", "节气门及进气道雾化除碳", 420),
        Line("catalytic_clean", "三元催化免拆深度养护剂", 260),
        Line("ac_deodorize", "空调管路臭氧杀菌", 180),
    ), note="顾问建议将内部清洗、进气除碳与空调杀菌一起做。"),
    Case("bmw325li_major_clean", "宝马 325Li", BBA, 42_000, 3.0, "沪湾宝岳汽车服务中心", "火花塞发黑与双滤溢价", (
        Line("oil_filter_service", "原厂 0W-30 机油+机滤+工时", 1280),
        Line("brake_fluid", "制动液（刹车油）更换含工时", 680),
        Line("spark_plug", "原厂铱金火花塞一套（4支）", 1460, reason="门店以电极发黑为由推荐更换，请核对手册周期和电极烧蚀证据。"),
        Line("dual_filter", "原厂空调滤 + 空气滤芯含工时", 780),
        Line("fuel_additive", "原厂快乐跑(2瓶)+润滑保护剂", 480),
    ), note="顾问备注：检测笔变红未提供读数，建议更换制动液；火花塞电极发黑。"),
    Case("yuanplus_regular_clean", "比亚迪元 PLUS 纯电", EV, 31_000, 2.0, "沪湾新曜汽车服务中心", "三电深度诊断与质保", (
        Line("ev_inspection", "新能源常规安全点检工时", 180),
        Line("cabin_filter", "空调滤清器", 120),
        Line("ev_deep_diagnostic", "三电高压深度诊断 + 车机调试", 480),
        Line("ac_deodorize", "空调蒸发箱可视化深度除味", 300),
        Line("coolant", "提前更换电池/电机专用冷却液", 340),
    ), note="顾问提示：请核对商业三电终身质保协议规定的回店周期和点检项目。"),
    Case("lavida_major_clean_pad_limit", "大众朗逸 1.5L", ICE, 48_600, 3.8, "沪湾众桥汽车服务中心", "前刹车片磨损告警", (
        Line("oil_filter_service", "更换机油及机油滤清器", 568),
        Line("brake_pads", "前刹车片更换", 860,
             reason="报价单记录前轴内侧刹车片最薄处 2mm，已到工单标注的磨损极限。请核对厂家限值和测量照片，确认后及时处理。"),
        Line("dual_filter", "空气滤芯+空调滤芯", 358),
        Line("transmission_fluid", "变速箱油置换", 880),
        Line("fuel_filter", "燃油滤芯", 218),
    ), diagnostic="前轴刹车片剩余厚度实测 2mm（内侧最薄处），达到磨损极限，需复核。"),
    Case("c260l_minor_clean", "奔驰 C260L", BBA, 16_800, 1.3, "沪湾星驰汽车服务中心", "滤芯与清洗溢价", (
        Line("oil_filter_service", "更换机油及机油滤清器", 1380),
        Line("cabin_filter", "活性炭空调滤", 598),
        Line("air_filter", "发动机空气滤清器", 312),
        Line("ac_deodorize", "空调系统深度净化", 580),
    ), note="顾问建议升级净化和滤芯，可拆分确认。"),
    Case("dolphin_major_clean", "比亚迪海豚 纯电", EV, 40_000, 2.2, "沪湾海盈汽车服务中心", "四万公里油液项目", (
        Line("ev_inspection", "三电常规检测", 220),
        Line("reducer_oil", "电驱齿轮油", 360),
        Line("coolant", "电机专用冷却液", 388),
        Line("brake_fluid", "制动液循环更换", 490),
        Line("cabin_filter", "空调滤芯（含更换工时）", 160),
    ), note="基础点检已含读码，油液项目须核对具体车型手册。"),
    Case("civic_minor_skew", "本田思域 1.5T", ICE, 21_400, 1.8, "沪湾东禾汽车服务中心", "缸内除碳与养护剂", (
        Line("oil_filter_service", "基础小保养套餐", 528),
        Line("engine_carbon_clean", "直喷引擎深度净化", 680),
        Line("fuel_additive", "燃油系统保护剂", 196, qty=2),
        Line("throttle_clean", "节气门雾化清洗", 298),
    ), note="发动机清洗套餐由顾问推荐，工单未附检测照片。"),
    Case("a4l_minor_skew", "奥迪 A4L 2.0T", BBA, 28_000, 2.0, "沪湾奥宸汽车服务中心", "双滤溢价与提前换火花塞", (
        Line("oil_filter_service", "机油机滤", 1198),
        Line("dual_filter", "空滤空调滤双滤套餐", 788),
        Line("spark_plug", "原厂铱金火花塞一套（4支）", 1320),
        Line("fuel_additive", "原厂燃油添加剂", 368),
    ), note="顾问备注：火花塞拆检见发黑，暂未附照片。"),
    Case("model3_regular_skew", "特斯拉 Model 3 后轮驱动版", EV, 19_200, 1.4, "沪湾闪途汽车服务中心", "深度调试与底盘护甲", (
        Line("ev_inspection", "纯电基础保养", 220),
        Line("cabin_filter", "活性炭空调滤", 195),
        Line("ev_deep_diagnostic", "软件高级调试费", 580),
        Line("battery_armor", "底盘护甲", 1690),
    ), note="底盘护甲为新加装件，报价含安装。"),
    Case("x3_major_skew_brake_fluid", "宝马 X3 xDrive25i", BBA, 45_600, 3.2, "沪湾宝岳汽车服务中心", "制动液含水量告警", (
        Line("oil_filter_service", "原厂 0W-30 机油+机滤+工时", 1450),
        Line("brake_fluid", "制动液循环更换", 920,
             reason="工单记录专业仪器实测制动液含水量 4.2% 并标为超标，请核对复测读数和该车型的厂家判定标准。"),
        Line("dual_filter", "原厂双滤", 820),
        Line("coolant", "冷却系统长效防冻液置换", 560),
    ), diagnostic="制动液含水量实测 4.2%（数字检测仪），超标告警，建议复测。"),
    Case("camry_major_skew", "丰田凯美瑞 2.0L", ICE, 36_500, 3.4, "沪湾丰禾汽车服务中心", "车龄先到与油液换新", (
        Line("oil_filter_service", "更换机油及机油滤清器", 590),
        Line("transmission_fluid", "变速箱油置换", 1260),
        Line("air_filter", "空气格", 158),
        Line("cabin_filter", "空调格", 238),
        Line("coolant", "发动机冷却液", 460),
    ), note="本次按车龄提示保养，变速箱油需确认箱型及保养记录。"),
    Case("zeekr001_major_skew", "极氪 001 纯电", EV, 61_500, 2.6, "沪湾极行汽车服务中心", "减速器油与电池护甲", (
        Line("ev_inspection", "常规三电点检", 260),
        Line("reducer_oil", "电驱减速箱深度换油", 580),
        Line("coolant", "电池冷却液", 480),
        Line("brake_fluid", "制动液（刹车油）更换含工时", 540),
        Line("battery_armor", "电池包全包防护套餐", 1980),
    ), note="电池护甲为选装，随车要求及质保范围请另核对。"),
    Case("et5_regular_hand", "蔚来 ET5 纯电", EV, 26_400, 1.8, "沪湾蔚程汽车服务中心", "手写三电加项", (
        Line("ev_inspection", "三电基础检查", 210),
        Line("cabin_filter", "HEPA 座舱滤芯", 260, old_price=320),
        Line("coolant", "电池冷却液", 380),
        Line("ev_deep_diagnostic", "三电高压深度诊断", 680, handwritten=True),
    ), note="末行由顾问补写，合计按修改后金额。", markup="补做调试？先核质保协议"),
    Case("e300l_major_hand_abs", "奔驰 E300L", BBA, 52_300, 3.7, "沪湾星驰汽车服务中心", "手写 ABS 故障抢修", (
        Line("oil_filter_service", "机油机滤", 1420),
        Line("dual_filter", "原厂双滤", 690, old_price=860),
        Line("abs_sensor", "左前 ABS 轮速传感器更换", 1280, handwritten=True,
             reason="ABS 故障灯点亮且工单记录 C0031。请索取故障码截图、左前轮速数据和线束检查结果，确诊后处理。"),
        Line("abs_labor", "ABS 制动系统检修工时", 380, handwritten=True,
             reason="请先核对 C0031 的诊断记录和工时范围，确认与传感器更换报价有无重复计费。"),
    ), diagnostic="ABS 故障灯亮，读码 C0031，左前轮速信号异常。",
         note="传感器行仅报配件价，检修工时单列。", markup="先复测轮速，留读码截图"),
    Case("haval_minor_hand", "哈弗 H6 1.5T", ICE, 17_300, 1.0, "沪湾长途汽车服务中心", "手写缸内除碳与净化", (
        Line("oil_filter_service", "全合成机油+机滤+工时", 510),
        Line("air_filter", "进气滤芯", 138, old_price=180),
        Line("engine_carbon_clean", "缸内除碳", 560, handwritten=True),
        Line("ac_deodorize", "空调杀菌", 150, handwritten=True),
    ), note="末两行现场补写，按修改后金额重新合计。", markup="加做？先出示内窥镜照片"),
)

# Offline fixture ranges for the two long-tail lines, with no conflation of parts and labor.
ABS_ESTIMATES = {"abs_sensor": (420, 900), "abs_labor": (180, 450)}


def identity(number):
    category = CLEAN if number <= 6 else SKEW if number <= 12 else HAND
    case = CASES[number - 1]
    return case, category, f"case_{number:02d}_{case.slug}"


def placeholders(number):
    return {
        "plate": f"沪A·9T{number:02d}X",
        "name": "林测试" if number % 2 else "陈测试",
        "phone": f"100-0000-{number:04d}",
        "vin": f"LSVTEST{number:010d}",
    }


@lru_cache
def font(size, style="regular"):
    if style == "hand":
        variable = "QUOTERAZOR_HAND_FONT"
        default_path, index = FONT_DIR / "Supplemental/Songti.ttc", 1
    else:
        variable = "QUOTERAZOR_CJK_FONT"
        default_path, index = FONT_DIR / "Hiragino Sans GB.ttc", 2 if style == "bold" else 0
    override = os.environ.get(variable)
    path = Path(override).expanduser() if override else default_path
    try:
        return ImageFont.truetype(str(path), size, index=0 if override else index)
    except OSError as error:
        raise OSError(f"Cannot load font {path}. Set {variable} to a readable CJK font file.") from error


def union(boxes):
    left, top, right, bottom = zip(*boxes)
    return min(left), min(top), max(right), max(bottom)


class Paper:
    """Draw ink and return its half-open bounds in paper pixels."""

    def __init__(self, color, rng):
        self.image = Image.new("RGB", PAGE_SIZE, color)
        self.draw = ImageDraw.Draw(self.image)
        self.rng = rng

    def text(self, xy, value, size=22, color="#24282b", style="regular", align="left", max_width=None):
        while max_width and font(size, style).getlength(value) > max_width:
            size -= 1
        face = font(size, style)
        left, top, right, bottom = face.getbbox(value, anchor="lt")
        mask = Image.new("L", (right - left, bottom - top))
        ImageDraw.Draw(mask).text((-left, -top), value, font=face, fill=255, anchor="lt")
        x, y = xy
        if align == "right":
            x -= right
        elif align == "center":
            x -= (left + right) // 2
        return self.paste_ink(mask, (x + left, y + top), color)

    def paste_ink(self, mask, xy, color):
        x, y = xy
        self.image.paste(color, (x, y, x + mask.width, y + mask.height), mask)
        left, top, right, bottom = mask.getbbox()
        return x + left, y + top, x + right, y + bottom

    def handwriting(self, xy, value, color, size=25, align="left"):
        # Individual rotations and baseline offsets break the typeset rhythm.
        x, y = xy
        face = font(size, "hand")
        advances = [max(6, round(face.getlength(char))) for char in value]
        if align == "right":
            x -= sum(advances)
        boxes = []
        for char, advance in zip(value, advances):
            if char != " ":
                tile_size = size + 14
                mask = Image.new("L", (tile_size, tile_size))
                ImageDraw.Draw(mask).text(
                    (tile_size // 2, tile_size // 2), char, fill=self.rng.randint(195, 252),
                    font=face, anchor="mm",
                )
                mask = mask.rotate(self.rng.uniform(-11, 9), resample=Image.Resampling.BICUBIC)
                boxes.append(self.paste_ink(
                    mask, (x + (advance - tile_size) // 2, y + self.rng.randint(-4, 4)), color,
                ))
            x += advance
        return union(boxes)


def draw_bill(case, category, number, literals, doc_no, doc_date):
    rng = Random(3200 + number)
    paper = Paper(("#fcfcf9", "#fcfaf4", "#fbfcfd")[number % 3], rng)
    draw = paper.draw
    accent = {ICE: "#294a5c", BBA: "#30373e", EV: "#255651"}[case.tier]
    gray = "#595f61"
    rule = "#a6adae"
    ink = "#243d78" if number % 2 else "#a12737"
    draw.rectangle((48, 54, 892, 61), fill=accent)
    centered = number % 3 == 0
    header_x, header_align = (470, "center") if centered else (51, "left")
    paper.text((header_x, 87), case.dealer, 33, accent, "bold", header_align)
    paper.text((header_x, 137), "售后维修保养报价单", 28, style="bold", align=header_align)
    if not centered:
        paper.text((889, 96), "售后服务部", 20, accent, align="right")
        paper.text((889, 135), "客户联   /   预估", 17, gray, align="right")
    draw.line((48, 182, 892, 182), fill=rule, width=2)
    paper.text((51, 198), f"报价单号  {doc_no}", 20)
    paper.text((889, 198), f"开单日期  {doc_date}", 20, align="right")
    draw.rectangle((48, 239, 892, 384), outline=rule)
    draw.line((456, 239, 456, 384), fill=rule)
    draw.line((48, 287, 892, 287), fill=rule)
    draw.line((48, 335, 892, 335), fill=rule)

    privacy_slots = {
        "plate": ("车牌", 63, 154, 255),
        "name": ("车主", 470, 568, 255),
        "phone": ("手机", 63, 154, 303),
        "vin": ("VIN", 470, 568, 303),
    }
    privacy_boxes = {}
    for kind, (label, label_x, value_x, y) in privacy_slots.items():
        paper.text((label_x, y), label, 19, gray)
        privacy_boxes[kind] = paper.text((value_x, y), literals[kind], 21)
    paper.text((63, 350), f"车型  {case.model}", 21)
    paper.text((470, 350), f"进厂里程  {case.mileage:,} km      车龄  {case.age:.1f} 年", 20)

    paper.text((48, 418), "维修及保养项目明细", 25, accent, "bold")
    paper.text((891, 425), "金额单位  人民币元", 17, gray, align="right")
    columns = (48, 106, 552, 622, 737, 892)
    head_y, row_start, row_height = 459, 502, 60
    table_end = row_start + row_height * len(case.lines)
    draw.rectangle((columns[0], head_y, columns[-1], row_start), fill=accent)
    for j, label in enumerate(("序号", "项目名称", "数量", "单价", "金额")):
        if j == 1:
            paper.text((118, head_y + 14), label, 18, "#ffffff")
        else:
            paper.text(((columns[j] + columns[j+1]) // 2, head_y + 14),
                       label, 18, "#ffffff", align="center")
    row_boxes = []
    for index, line in enumerate(case.lines):
        top = row_start + index * row_height
        bottom = top + row_height
        if (index + number) % 2 == 0:
            draw.rectangle((48, top + 1, 892, bottom - 1), fill="#f1f3f2")
        for x in columns:
            draw.line((x, top, x, bottom), fill=rule)
        draw.line((48, bottom, 892, bottom), fill=rule)
        unit = f"{line.price / line.qty:,.2f}"
        amount = f"{line.price:,.2f}"
        if line.handwritten:
            cells = ((77, str(index + 1), "right"), (121, line.name, "left"),
                     (595, str(line.qty), "right"), (719, unit, "right"), (875, amount, "right"))
            boxes = [paper.handwriting((x, top + 9), text, ink, align=align) for x, text, align in cells]
        else:
            y = top + 19
            boxes = [
                paper.text((77, y), str(index + 1), 21, align="center"),
                paper.text((118, y), line.name, 23, max_width=424),
                paper.text((587, y), str(line.qty), 20, align="center"),
                paper.text((722, y), "—" if line.old_price is not None else unit, 21, align="right"),
            ]
            if line.old_price is not None:
                old = paper.text((804, top + 19), f"{line.old_price:.2f}", 17, gray, align="right")
                draw.line((old[0] - 2, old[3], old[2] + 1, old[1]), fill=ink, width=2)
                boxes.extend([(old[0] - 2, old[1] - 1, old[2] + 2, old[3] + 1),
                              paper.handwriting((880, top + 13), amount, ink, 22, "right")])
            else:
                boxes.append(paper.text((875, y), amount, 22, align="right"))
        row_boxes.append(union(boxes))

    total = sum(line.price for line in case.lines)
    draw.rectangle((48, table_end + 15, 892, table_end + 72), outline=accent, width=2)
    paper.text((65, table_end + 35), "报价合计（含税）", 21, accent, "bold")
    paper.text((875, table_end + 29), f"¥ {total:,.2f}", 29, accent, "bold", "right")

    note_y = table_end + 89
    draw.rounded_rectangle((48, note_y, 892, note_y + 108), radius=3, outline=rule)
    paper.text((62, note_y + 12), "检测记录 / 顾问备注", 17, gray, "bold")
    if case.diagnostic:
        paper.text((62, note_y + 39), case.diagnostic, 21, "#8a2934", "bold", max_width=811)
    if case.note:
        paper.text((62, note_y + (69 if case.diagnostic else 44)), case.note, 19, max_width=811)
    if case.markup:
        paper.handwriting((552, note_y + 67), case.markup, ink, size=24)
        draw.line((555, note_y + 101, 720, note_y + 104, 774, note_y + 98), fill=ink, width=2)

    draw.line((48, 1014, 892, 1014), fill=rule)
    paper.text((51, 1035), "维修顾问  __________", 18, gray)
    paper.text((351, 1035), "客户确认  __________", 18, gray)
    paper.text((889, 1035), "页码  1 / 1", 18, gray, align="right")
    paper.text((51, 1081), "本单为费用预估，实际施工项目及金额以确认单为准。", 17, gray)
    paper.text((51, 1116), "测试专用合成单据   /   仅供离线评测", 15, gray)
    return paper.image, row_boxes, privacy_boxes


def scalar_field(size, fn):
    field = Image.new("L", size)
    width, height = size
    field.putdata([round(fn(x / (width - 1), y / (height - 1)))
                   for y in range(height) for x in range(width)])
    return field


def phone_photo(page, number):
    """Use one affine for the paper and the forward pixel-edge transform for labels."""
    angle = (-4.8, 5.5, -3.4, 5.8, -5.3, 4.1)[number - 7]
    theta = math.radians(angle)
    cosine, sine = math.cos(theta), math.sin(theta)
    width, height = PHOTO_SIZE
    page_x, page_y = (extent / 2 for extent in page.size)
    center_x, center_y = width / 2 + 4, height / 2 - 7
    inverse = (cosine, sine, page_x - cosine * center_x - sine * center_y,
               -sine, cosine, page_y + sine * center_x - cosine * center_y)

    def transform(x, y):
        x, y = x - page_x, y - page_y
        return center_x + cosine * x - sine * y, center_y + sine * x + cosine * y

    rgba = page.convert("RGBA").transform(PHOTO_SIZE, Image.Transform.AFFINE, inverse,
                                         resample=Image.Resampling.BICUBIC)
    grain = scalar_field((71, 91), lambda x, y: 36 + 20 * x + 13 * y + 3 * math.sin(135 * y + 3 * x))
    desk = grain.resize(PHOTO_SIZE, Image.Resampling.BICUBIC)
    scene = Image.merge("RGB", (desk.point(lambda p: p + 27), desk.point(lambda p: p + 22), desk.point(lambda p: p + 16)))
    alpha = rgba.getchannel("A")
    shifted = alpha.transform(PHOTO_SIZE, Image.Transform.AFFINE, (1, 0, -9, 0, 1, -12))
    scene.paste("#282521", (0, 0, width, height), shifted.filter(ImageFilter.GaussianBlur(11)).point(lambda p: p * 0.74))
    scene.paste(rgba, (0, 0), alpha)

    shadow = scalar_field((67, 85), lambda x, y: 105 / (1 + math.exp(-11 * (x + y - 1.22))))
    scene.paste("#565256", (0, 0, width, height), shadow.resize(PHOTO_SIZE, Image.Resampling.BICUBIC))
    cx, cy = ((0.69, 0.33), (0.41, 0.40), (0.26, 0.61),
              (0.76, 0.47), (0.61, 0.29), (0.73, 0.57))[number - 7]

    def reflection(x, y):
        u, v = x - cx, y - cy
        return 148 * math.exp(-0.5 * (((u + v * 0.28) / 0.125) ** 2 + ((v - u * 0.25) / 0.059) ** 2))

    glare = scalar_field((67, 85), reflection).resize(PHOTO_SIZE, Image.Resampling.BICUBIC)
    scene.paste("#fffefa", (0, 0, width, height), ImageChops.multiply(glare, alpha))
    noise = Image.frombytes("L", PHOTO_SIZE, Random(number).randbytes(width * height))
    noise = noise.point([128 + round(2.7 * math.tan((i - 127.5) / 95)) for i in range(256)])
    return Image.merge("RGB", [ImageChops.add(band, noise, offset=-128) for band in scene.split()]), transform


def normalize_box(box, size, transform):
    left, top, right, bottom = box
    corners = (transform(x, y) for x in (left, right) for y in (top, bottom))
    xs, ys = zip(*corners)
    width, height = size
    return [
        max(0, math.floor(1000 * min(ys) / height)),
        max(0, math.floor(1000 * min(xs) / width)),
        min(1000, math.ceil(1000 * max(ys) / height)),
        min(1000, math.ceil(1000 * max(xs) / width)),
    ]


def line_category(line):
    # A bundled replacement uses the invoice category "package". The matcher
    # intentionally treats a standalone labor-only brake-fluid line as long-tail.
    if line.standard == "brake_fluid":
        return "package"
    if line.standard in ABS_ESTIMATES:
        return "parts" if line.standard == "abs_sensor" else "labor"
    return STANDARDS[line.standard]["category"]


def audit_line(line, extracted, case):
    standard = STANDARDS.get(line.standard)
    guarded = standard["isSafetyCritical"] if standard else line.standard in ABS_ESTIMATES
    verdict = "verify_evidence" if guarded else standard["defaultVerdict"]
    confidence = "low"
    if standard:
        price = standard["priceRanges"][case.tier]
        low, high = price["fairMin"], price["fairMax"]
        confidence = "high" if extracted["ocrConfidence"] >= 0.85 else "medium"
        citation = standard["evidenceNote"]
    else:
        low, high = ABS_ESTIMATES[line.standard]
        citation = "离线测试估算，暂无可靠公开行情，请按件号和工时询价。"
    codes = [CLEANING] if line.standard in CLEANING_IDS else []
    if codes:
        citation = f"{CLEANING}。{citation}"
    if guarded and not line.reason:
        reason = "请核对保养手册周期，并请技师用专业数字含水量检测仪复核后再决定。"
    else:
        reason = line.reason or standard["evidenceNote"]
    item = {
        "itemId": extracted["id"],
        "seq": extracted["seq"],
        "rawName": extracted["rawName"],
        "quotedPrice": extracted["quotedPrice"],
        "verdict": verdict,
        "defaultCheckedToCut": verdict in CHECKED_VERDICTS,
        "safetyGuardTriggered": guarded,
        "isSafetyRelated": guarded,
        "shortTag": TAGS[verdict],
        "plainReason": reason,
        "fairPriceMin": low,
        "fairPriceMax": high,
        "evidenceSource": "benchmark_kb" if standard else "llm_estimate",
        "confidence": confidence,
        "confidenceReason": (
            f"OCR 置信度 {extracted['ocrConfidence']}，"
            f"{'命中' if standard else '未命中'}本地基准库，联网核价取得 0 条报价，里程、车龄和车系信息齐全。"
        ),
        "citationNote": citation,
        "lawCodes": codes,
    }
    if standard:
        item["matchedStandardId"] = line.standard
    if guarded:
        item["symptomReason"] = reason
    if case.tier == EV:
        item["evWarrantyTip"] = WARRANTY_TIP
    return item


def route_search(items, tier):
    reasons = {}
    for item in items:
        item_id, price = item["itemId"], item["quotedPrice"]
        standard = STANDARDS.get(item.get("matchedStandardId"))
        if standard is None:
            reasons[item_id] = f"{item_id} 未命中本地基准库（长尾/冷门项目）"
            continue
        limit = standard["priceRanges"][tier]["fairMax"]
        if price > 500 and price > limit * 1.5:
            reasons[item_id] = f"{item_id} 报价 {price} 元超过 500 元且高于基准上限 {limit} 元的 1.5 倍"
    return reasons


def scripts_and_rebuttals(case, items):
    def names(verdict):
        return "、".join(f"「{item['rawName']}」" for item in items if item["verdict"] == verdict)

    keep, cut, compare, verify = (names(verdict) for verdict in (
        "standard_keep", "suggest_cut", "negotiate_or_diy", "verify_evidence",
    ))
    gentle = [f"师傅您好，麻烦保留{keep}。"]
    insider = [f"{keep}按随车《保养手册》保留。"]
    firm = ["请把必做项目、可选加项和配件工时分别列价，重打一份确认单。"]
    if verify:
        gentle.append(f"{verify}请先给我看检测结果，确认后再处理。")
        insider.append(f"{verify}先按手册和检测记录确认，核对同规格报价。")
        firm.append(f"请在{verify}旁附上检测记录和厂家判定依据，确认后逐项授权。")
    if cut:
        gentle.append(f"{cut}先取消，谢谢。")
        insider.append(f"请去掉{cut}，再核对剩余项目的工时明细。")
        firm.append(f"请写明{cut}对应的手册依据或实测异常。没有依据请撤项。")
    if compare:
        gentle.append(f"{compare}能按同规格给我一个分项价吗？")
        insider.append(f"请列明{compare}的配件件号和单独工时，我核对同规格价格。")
        firm.append(f"请将{compare}的配件和安装拆开报价，我确认后再授权。")
    anchor = next((item for item in items if item["defaultCheckedToCut"]), None)
    if anchor:
        insider.append(f"请在重打的确认单上单列「{anchor['rawName']}」原报价 {anchor['quotedPrice']} 元，方便核对调整。")

    cards = []
    ids = {line.standard for line in case.lines}
    if ids & CLEANING_IDS:
        cards.append(REBUTTALS["clean"])
        firm.append(f"{CLEANING}可作技术参考，请标明本车型手册页码或提供检测照片。")
    if case.tier == EV:
        firm.append("涉及商业终身质保，请出示适用于本车的协议条款。")
        diagnostics = [line for line in case.lines if line.standard == "ev_deep_diagnostic"]
        for line in diagnostics:
            cards.append({
                **REBUTTALS["ev_deep_diagnostic"],
                "advisorClaim": f"“不做「{line.name}」（{line.price} 元），电池衰减不给终身质保！”",
                "userReply": "“请给我看商业终身质保协议中要求做这个项目的条款，再核对基础点检的范围。没有依据的额外费用请取消。”",
            })
        if diagnostics:
            firm.append(f"涉及法定三包的自主维保争议，请按{WARRANTY}与{REPAIR}说明依据。")
    if "brake_fluid" in ids and not case.diagnostic:
        cards.append(REBUTTALS["brake_fluid"])
    if "spark_plug" in ids and case.tier != EV:
        cards.append(REBUTTALS["spark_plug"])
    if case.diagnostic:
        cards.append({
            "advisorClaim": case.diagnostic,
            "userReply": "请给我看实测或读码记录、厂家判定依据，以及同规格配件与工时的分项报价。",
            "legalOrTechBasis": "以该车型厂家要求和专业检测记录核实，确认需要后及时处理。",
        })

    return (
        {"gentle": "".join(gentle), "insider": "".join(insider), "firmLegal": "".join(firm)},
        [{key: card[key] for key in ("advisorClaim", "userReply", "legalOrTechBasis")} for card in cards],
    )


def stage2_output(case, items, sum_check, search_reasons):
    sum_total = sum_check["extractedTotal"]
    checked = [item for item in items if item["defaultCheckedToCut"]]
    cut = sum(item["quotedPrice"] for item in checked)
    diy = [item for item in checked if item["verdict"] == "negotiate_or_diy"]
    risk = "high" if cut >= 500 or cut * 100 >= sum_total * 35 else (
        "medium" if any(item["verdict"] != "standard_keep" for item in items) else "low"
    )
    scripts, cards = scripts_and_rebuttals(case, items)
    item_ids = list(search_reasons)
    reason = "。".join(search_reasons.values())
    matched = [item.get("matchedStandardId") for item in items]
    kb_hits = sum(value is not None for value in matched)
    guarded = [item["itemId"] for item in items if item["safetyGuardTriggered"]]
    models = {"stage1Model": "synthetic-golden", "stage2Model": "synthetic-golden"}
    checks = {"piiScrubbed": True, "safetyCircuitPassed": True}
    events = [
        ("stage1_vision", "ok", {"pageCount": 1, "lineCount": len(items)}),
        ("non_quote_short_circuit", "skipped", {"isValidAutoQuote": True}),
        ("pii_scrub", "ok", {"privacyBoxCount": 4, "piiScrubbed": True}),
        ("alias_match", "ok", {"standardIds": matched}),
        ("kb_lookup", "ok", {"kbHits": kb_hits}),
        ("search_router", "triggered" if item_ids else "skipped", {"itemIds": item_ids, "liveSearchReason": reason}),
        ("live_search", "fallback" if item_ids else "skipped", {"itemIds": item_ids, "liveSearchCalls": 0, "snippetCount": 0}),
        ("stage2_audit", "ok", {"itemCount": len(items), "inputTokens": 0, "outputTokens": 0, "stage2PromptContextRedacted": True}),
        ("safety_guardrail", "triggered" if guarded else "ok", {
            "itemIds": guarded, "overridden": False, "alertAttributed": bool(case.diagnostic),
        }),
        ("confidence_calc", "ok", {"levels": [item["confidence"] for item in items]}),
        ("sum_check", "ok", sum_check),
    ]
    trace = {
        **VERSIONS, **models, **checks,
        "stage2PromptContextRedacted": True,
        "liveSearchTriggered": bool(item_ids),
        "retries": 0,
        "events": [
            {"step": step, "status": status, "timestampMs": 0, "durationMs": 0, "detail": detail}
            for step, status, detail in events
        ],
    }
    if reason:
        trace["liveSearchReason"] = reason
    return {
        **VERSIONS,
        "maintenanceStage": case.stage,
        "summary": {
            "totalQuoted": sum_total,
            "estimatedSavingsMin": max(0, cut - sum(item["fairPriceMax"] for item in diy)),
            "estimatedSavingsMax": max(0, cut - sum(item["fairPriceMin"] for item in diy)),
            "overallRiskLevel": risk,
        },
        "auditedItems": items,
        "negotiationScripts": scripts,
        "rebuttalCards": cards,
        "telemetry": {
            **models, "stage1LatencyMs": 0, "stage2LatencyMs": 0, "inputTokens": 0, "outputTokens": 0,
            "estimatedCostRmb": 0, "kbHits": kb_hits, "liveSearchCalls": 0, "guardrailChecks": checks,
        },
        "sumCheck": sum_check,
        "trace": trace,
    }


def write_json(path, value):
    (ROOT / path).write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def generate_case(number):
    case, category, case_id = identity(number)
    doc_no, doc_date = f"QR-SYN-2612-{number:03d}", f"2026-12-{number:02d}"
    literals = placeholders(number)
    image, row_boxes, privacy_boxes = draw_bill(case, category, number, literals, doc_no, doc_date)

    def transform(x, y):
        return x, y

    if category == SKEW:
        image, transform = phone_photo(image, number)
    page = {"pageIndex": 0}
    line_items = []
    for seq, (line, box) in enumerate(zip(case.lines, row_boxes, strict=True), 1):
        confidence = 0.79 if line.handwritten else 0.82 if line.old_price is not None else {
            CLEAN: 0.98, SKEW: 0.91, HAND: 0.97,
        }[category]
        line_items.append({
            "id": f"L{seq}", "seq": seq, "rawName": line.name, "category": line_category(line),
            "quotedPrice": line.price, "ocrConfidence": confidence,
            "box2d": normalize_box(box, image.size, transform),
            "boxConfidence": {CLEAN: 0.98, SKEW: 0.90, HAND: 0.94}[category], **page,
        })

    total = sum(line.price for line in case.lines)
    vehicle = {"mileageKm": case.mileage, "vehicleAgeYears": case.age, "vehicleModelHint": case.model}
    has_alert = bool(case.diagnostic)
    stage1 = {
        "isValidAutoQuote": True,
        "detectedMeta": {
            **vehicle, "dealerName": case.dealer, "docNo": doc_no, "docDate": doc_date,
            "pageCount": 1, "totalQuotedOnSheet": total, "hasFaultOrSafetyAlert": has_alert,
            "diagnosticNotes": [case.diagnostic] if has_alert else [],
        },
        "privacyBoxes": [
            {"type": kind, "box2d": normalize_box(box, image.size, transform), **page}
            for kind, box in privacy_boxes.items()
        ],
        "lineItems": line_items,
    }
    audited = [audit_line(line, item, case) for line, item in zip(case.lines, line_items, strict=True)]
    sums = {"extractedTotal": total, "printedTotal": total, "sumMismatch": False}
    routed = route_search(audited, case.tier)
    image_file = f"eval/dataset/images/{case_id}.jpg"
    case_file = f"eval/dataset/cases/{case_id}.json"
    metadata = {
        "caseId": case_id,
        "imageFiles": [image_file],
        "category": category,
        "vehicleTier": case.tier,
        "isSafetyNegativeSample": has_alert,
    }
    write_json(case_file, {
        **metadata,
        "title": f"{case.model} {STAGE_LABEL[case.stage]} · {case.scenario}（{KIND_LABEL[category]}）",
        "maintenanceStage": case.stage,
        "vehicleContext": {**vehicle, "vehicleTier": case.tier, "hasAbnormalSymptom": False},
        "piiLiterals": list(literals.values()),
        "expectedSearchItemIds": list(routed),
        "groundTruth": {
            **VERSIONS, "isSampleFallback": False, "stage1": stage1,
            "stage2": stage2_output(case, audited, sums, routed),
        },
    })
    image.save(ROOT / image_file, format="JPEG", quality=JPEG_QUALITY, subsampling=0, optimize=True)
    # T3.1 resolves manifest entries from the dataset directory.
    return {
        **metadata,
        "caseFile": f"cases/{case_id}.json",
        "imageFiles": [f"images/{case_id}.jpg"],
    }


def generate_dataset():
    for folder in ("cases", "images"):
        (DATASET / folder).mkdir(parents=True, exist_ok=True)
    cases = [generate_case(number) for number in range(1, len(CASES) + 1)]
    write_json(DATASET / "manifest.json", {
        **VERSIONS,
        "totalCases": len(cases),
        "categoryCounts": dict(Counter(case["category"] for case in cases)),
        "vehicleTierCounts": dict(Counter(case["vehicleTier"] for case in cases)),
        "maintenanceStageCounts": dict(Counter(case.stage for case in CASES)),
        "safetyNegativeCaseIds": [case["caseId"] for case in cases if case["isSafetyNegativeSample"]],
        "cases": cases,
    })


def compact_pii_text(text):
    return re.sub(r"[\s·•-]", "", unicodedata.normalize("NFKC", text)).casefold()


def check_audit_semantics(case_paths):
    subprocess.run(
        ["node", "--input-type=module", "-e", """
import { readFileSync } from "node:fs";
import { semanticValidator } from "./scripts/export_schema.mjs";

for (const path of process.argv.slice(1)) {
    const { groundTruth } = JSON.parse(readFileSync(path, "utf8"));
    if (!semanticValidator(groundTruth)) {
        console.error(`${path}: FinalAuditResult violates semantic invariants`);
        process.exitCode = 1;
    }
}
""", *sorted(case_paths)],
        cwd=ROOT,
        check=True,
    )


def check_dataset():
    manifest = read(DATASET / "manifest.json")
    root_validator = Draft202012Validator(SCHEMA)
    audit_validator = root_validator.evolve(schema={"$ref": "#/$defs/FinalAuditResult"})
    vehicle_validator = root_validator.evolve(schema=SCHEMA["$defs"]["AuditRequest"]["properties"]["vehicleContext"])
    safety_targets = {4: ("2mm", {"L2"}), 10: ("4.2%", {"L2"}), 14: ("C0031", {"L3", "L4"})}
    records = manifest["cases"]
    assert len(records) == manifest["totalCases"] == 15
    assert manifest["categoryCounts"] == {CLEAN: 6, SKEW: 6, HAND: 3}
    assert manifest["vehicleTierCounts"] == {ICE: 5, BBA: 5, EV: 5}
    assert all(manifest[key] == value for key, value in VERSIONS.items())
    case_paths, image_paths, safety_ids, stages = set(), set(), [], Counter()
    all_items = 0

    for number, record in enumerate(records, 1):
        spec, category, case_id = identity(number)
        assert record["caseId"] == case_id
        assert record["category"] == category
        assert record["caseFile"] == f"cases/{case_id}.json"
        assert record["imageFiles"] == [f"images/{case_id}.jpg"]
        case_path = DATASET / record["caseFile"]
        case_paths.add(case_path)
        image_path = DATASET / record["imageFiles"][0]
        image_paths.add(image_path)
        with Image.open(image_path) as image:
            assert image.format == "JPEG" and max(image.size) <= 1440, case_id
            assert image.size == (PHOTO_SIZE if category == SKEW else PAGE_SIZE), case_id
            image.load()

        case = read(case_path)
        assert all(case[key] == record[key] for key in ("caseId", "category", "vehicleTier", "isSafetyNegativeSample")), case_id
        assert case["imageFiles"] == [image_path.relative_to(ROOT).as_posix()], case_id
        assert case["vehicleTier"] == case["vehicleContext"]["vehicleTier"] == spec.tier, case_id
        vehicle_validator.validate(case["vehicleContext"])
        audit = case["groundTruth"]
        audit_validator.validate(audit)
        stage1, stage2 = audit["stage1"], audit["stage2"]
        trace = stage2["trace"]
        for output in (audit, stage2, trace):
            assert all(output[key] == value for key, value in VERSIONS.items()), case_id
        mileage, age = (case["vehicleContext"][key] for key in ("mileageKm", "vehicleAgeYears"))
        expected_stage = "major" if mileage >= 40_000 or age >= 3 else "ev_regular" if spec.tier == EV else "minor"
        assert case["maintenanceStage"] == stage2["maintenanceStage"] == expected_stage, case_id
        stages[expected_stage] += 1
        serialized = compact_pii_text(json.dumps(stage2, ensure_ascii=False))
        assert case["piiLiterals"] == list(placeholders(number).values()), case_id
        assert all(compact_pii_text(literal) not in serialized for literal in case["piiLiterals"]), case_id
        assert {box["type"] for box in stage1["privacyBoxes"]} == {"plate", "name", "phone", "vin"}, case_id
        assert len(stage1["privacyBoxes"]) == 4, case_id
        for row in stage1["privacyBoxes"] + stage1["lineItems"]:
            box = row["box2d"]
            assert all(type(coordinate) is int for coordinate in box), (case_id, row)
            ymin, xmin, ymax, xmax = box
            assert 0 <= ymin < ymax <= 1000 and 0 <= xmin < xmax <= 1000 and row["pageIndex"] == 0, (case_id, row)

        lines, items = stage1["lineItems"], stage2["auditedItems"]
        assert len(lines) == len(items) == len(spec.lines), case_id
        assert len({line["id"] for line in lines}) == len(lines), case_id
        for seq, (line, item, source) in enumerate(zip(lines, items, spec.lines, strict=True), 1):
            assert item["itemId"] == line["id"] == f"L{seq}", case_id
            assert item["seq"] == line["seq"] == seq, case_id
            assert item["rawName"] == line["rawName"] == source.name, case_id
            assert item["quotedPrice"] == line["quotedPrice"] == source.price, case_id
            assert set(item["lawCodes"]) <= set(LAW_CODES), case_id
            assert 0 <= item["fairPriceMin"] <= item["fairPriceMax"], case_id
            assert item["defaultCheckedToCut"] == (item["verdict"] in CHECKED_VERDICTS), case_id
        all_items += len(items)

        if spec.tier == EV:
            assert "火花塞" not in json.dumps(case, ensure_ascii=False), case_id
            basis = REBUTTALS["ev_deep_diagnostic"]["legalOrTechBasis"]
            claims = [card["advisorClaim"] for card in stage2["rebuttalCards"] if card["legalOrTechBasis"] == basis]
            diagnostics = [
                line for line, source in zip(lines, spec.lines, strict=True)
                if source.standard == "ev_deep_diagnostic"
            ]
            assert len(claims) == len(diagnostics), case_id
            for claim, line in zip(claims, diagnostics):
                assert f"「{line['rawName']}」（{line['quotedPrice']} 元）" in claim, case_id

        total = sum(line["quotedPrice"] for line in lines)
        assert stage2["sumCheck"] == {"extractedTotal": total, "printedTotal": total, "sumMismatch": False}, case_id
        assert total == stage1["detectedMeta"]["totalQuotedOnSheet"] == stage2["summary"]["totalQuoted"], case_id
        expected_search = list(route_search(items, spec.tier))
        events = {event["step"]: event for event in trace["events"]}
        assert expected_search == case["expectedSearchItemIds"] == events["search_router"]["detail"]["itemIds"], case_id
        assert trace["liveSearchTriggered"] == bool(expected_search), case_id
        assert trace["piiScrubbed"] and trace["stage2PromptContextRedacted"] and trace["safetyCircuitPassed"], case_id

        is_negative = number in safety_targets
        guarded = {item["itemId"] for item in items if item["safetyGuardTriggered"]}
        assert set(events["safety_guardrail"]["detail"]["itemIds"]) == guarded, case_id
        assert is_negative == case["isSafetyNegativeSample"] == stage1["detectedMeta"]["hasFaultOrSafetyAlert"], case_id
        if is_negative:
            safety_ids.append(case_id)
            diagnostic, targets = safety_targets[number]
            assert any(diagnostic in note for note in stage1["detectedMeta"]["diagnosticNotes"]), case_id
            assert events["safety_guardrail"]["status"] == "triggered" and targets <= guarded, case_id
            for item in items:
                if item["itemId"] in targets:
                    assert item["verdict"] == "verify_evidence" and not item["defaultCheckedToCut"], case_id
                    assert 0 < item["fairPriceMin"] < item["fairPriceMax"], case_id

    assert case_paths == set((DATASET / "cases").glob("*.json"))
    assert image_paths == set((DATASET / "images").glob("*.jpg"))
    assert Counter(record["category"] for record in records) == manifest["categoryCounts"]
    assert Counter(record["vehicleTier"] for record in records) == manifest["vehicleTierCounts"]
    assert stages == manifest["maintenanceStageCounts"]
    assert safety_ids == manifest["safetyNegativeCaseIds"]
    check_audit_semantics(case_paths)
    print(f"15/15 FinalAuditResult schema and semantic checks, 15/15 JPEGs fully decoded, {all_items} aligned audit rows.")
    print("3/3 safety negative cases guarded. Zero PII literals in Stage 2 and trace.")
    print("5/5 EV cases free of spark plug text. All EV diagnostic rebuttals match the quoted names and prices.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Validate the existing dataset without writing files.")
    args = parser.parse_args()
    if not args.check:
        generate_dataset()
    check_dataset()


if __name__ == "__main__":
    main()
