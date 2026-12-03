"""
DawnAir - tts_briefing (Google Cloud Text-to-Speech 음성 합성)
write_script 결과(대본 JSON)를 받아 지역별 방송 mp3를 만들고 S3에 저장한 뒤,
대본에 음성 정보(audio)를 붙여 다음 단계(save_briefing)로 넘긴다.

동작
  1) 재생 순서대로 파트를 만든다: 오프닝 → 날씨(지역별) → 뉴스 꼭지 → 클로징
  2) 파트마다 Google TTS text:synthesize 호출 (요청 1회 입력 5,000바이트 제한이라 파트별로 나눔)
     - 날씨를 뺀 파트는 모든 지역이 같으니 한 번만 합성해서 재사용
     - 파트 끝에 무음(PAUSE_SEC초)을 직접 이어 붙여 코너가 넘어가는 느낌을 줌
       (Google의 pause 마크업은 Chirp3-HD 추임새가 늘어서 쓰지 않음)
     - 보내기 전에 숫자를 한글로 풀어 씀 (5500 → 오천오백, 3명 → 세 명, 6월 → 유월)
  3) 지역별로 mp3 조각을 이어 붙여 audio/YYYY/MM/DD/briefing-{지역}.mp3 로 저장
  4) mp3 프레임을 세서 파트별 실제 시작 시간(챕터)과 전체 길이를 계산

입력: write_script 반환값 그대로
출력: 입력 + "audio": {지역: {"key", "duration", "chapters": [{"key", "start"}]}}
환경 변수: BUCKET, GOOGLE_TTS_API_KEY,
          VOICE_NAME(기본 ko-KR-Chirp3-HD-Zephyr), SPEAKING_RATE(기본 1.0), PAUSE_SEC(기본 0.8)
Lambda 설정: Python 3.12+ / 타임아웃 2분 / 메모리 256MB / 계층 없음 (표준 라이브러리 urllib 사용)
권한: s3:PutObject
"""
import base64
import json
import os
import re
import urllib.request

import boto3

BUCKET = os.environ["BUCKET"]
API_KEY = os.environ["GOOGLE_TTS_API_KEY"]
VOICE_NAME = os.environ.get("VOICE_NAME", "ko-KR-Chirp3-HD-Zephyr")
SPEAKING_RATE = float(os.environ.get("SPEAKING_RATE", "1.0"))
TTS_URL = "https://texttospeech.googleapis.com/v1/text:synthesize"

MAX_BYTES = 4000      # Google 한 번에 5,000바이트 제한보다 여유 있게 (한글은 1자 = 3바이트)
PAUSE_SEC = float(os.environ.get("PAUSE_SEC", "0.8"))  # 코너 사이 쉼 (초)

# 발음 교정 사전: 대본에 이 단어가 나오면 오른쪽처럼 바꿔서 읽게 함
PRONOUNCE = {
    "IT/과학": "IT 과학",
    "환경/기후": "환경 기후",
    "~": "에서 ",          # 2006~2010년 → 2006에서 2010년
    # "LH": "엘에이치",
}

s3 = boto3.client("s3")


# ---------------------------------------------------------------- 읽기 교정
# 숫자를 그대로 보내면 "5500"을 "오오백"처럼 잘못 읽는 경우가 있어서, 음성용 텍스트만 한글로 풀어 쓴다.
# (화면에 보이는 대본은 숫자 그대로)
_DIGIT = "영일이삼사오육칠팔구"
_NATIVE_ONES = ["", "한", "두", "세", "네", "다섯", "여섯", "일곱", "여덟", "아홉"]
_NATIVE_TENS = ["", "열", "스물", "서른", "마흔", "쉰", "예순", "일흔", "여든", "아흔"]
# 고유어 수사로 읽는 단위 (숫자가 이 범위 이하일 때만): "3명" → "세 명", "10시" → "열 시"
_NATIVE_COUNTERS = {"시간": 24, "시": 12, "명": 20, "개": 20, "곳": 20, "살": 99, "가지": 20, "마리": 20, "번째": 20}
_NUM = re.compile(
    r"(?<![A-Za-z0-9.])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?![A-Za-z0-9])"
    r"(\s?)(" + "|".join(sorted(_NATIVE_COUNTERS, key=len, reverse=True)) + r"|월)?")


def sino(n):
    """정수 → 한자어 수사: 5500 → 오천오백, 825 → 팔백이십오, 10000 → 만"""
    if n == 0:
        return "영"
    out, units = "", ["", "만", "억", "조", "경"]
    i = 0
    while n:
        n, g = divmod(n, 10000)
        if g:
            s = ""
            for pos, name in ((1000, "천"), (100, "백"), (10, "십"), (1, "")):
                d, g = divmod(g, pos)
                if d:
                    s += ("" if d == 1 and name else _DIGIT[d]) + name
            if s == "일" and units[i] == "만" and not n:
                s = ""          # 10000 → "만" (일만 X)
            out = s + units[i] + out
        i += 1
    return out


def native(n, before_counter=True):
    """1~99 → 고유어 수사 (단위 앞 형태): 3 → 세, 20 → 스무, 21 → 스물한"""
    t, o = divmod(n, 10)
    if n == 20 and before_counter:
        return "스무"
    return _NATIVE_TENS[t] + _NATIVE_ONES[o]


def _read(m):
    num, frac, sp, unit = m.group(1), m.group(2), m.group(3), m.group(4)
    n = int(num.replace(",", ""))
    if unit == "월" and not frac:
        return {6: "유", 10: "시"}.get(n, sino(n)) + "월"
    if unit and unit != "월" and not frac and 1 <= n <= _NATIVE_COUNTERS[unit]:
        if unit == "번째" and n == 1:
            return "첫 번째"
        return native(n) + " " + unit
    s = sino(n)
    if frac:
        s += " 점 " + "".join(_DIGIT[int(c)] for c in frac)
    return s + sp + (unit or "")


def read_numbers(text):
    """음성용: 숫자를 한글로 풀어 쓴다. 영문자와 붙은 숫자(G7, 5G)는 그대로 둔다."""
    text = text.replace("%", "퍼센트")
    return _NUM.sub(_read, text)


def fix_pronounce(text):
    for word, alias in PRONOUNCE.items():
        text = text.replace(word, alias)
    return read_numbers(text)


# ---------------------------------------------------------------- 합성


def chunks(text):
    """MAX_BYTES 보다 긴 파트는 문장 단위로 나눈다."""
    out, cur = [], ""
    for s in re.split(r"(?<=[.!?])\s+", text.strip()):
        cand = f"{cur} {s}".strip()
        if cur and len(cand.encode("utf-8")) > MAX_BYTES:
            out.append(cur)
            cur = s
        else:
            cur = cand
    return out + ([cur] if cur else [])


def request_tts(text):
    body = {
        "input": {"text": text},
        "voice": {"languageCode": "ko-KR", "name": VOICE_NAME},
        "audioConfig": {"audioEncoding": "MP3", "speakingRate": SPEAKING_RATE},
    }
    req = urllib.request.Request(
        f"{TTS_URL}?key={API_KEY}",
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        return base64.b64decode(json.load(r)["audioContent"])


def synth(text, pause):
    audio = b"".join(request_tts(p) for p in chunks(fix_pronounce(text)))
    return audio + silence(audio, PAUSE_SEC) if pause else audio


def silence(ref, seconds):
    """ref mp3와 같은 형식(샘플레이트·비트레이트)의 무음 프레임을 seconds 만큼 만든다.
    헤더 뒤를 0으로 채운 mp3 프레임은 소리 데이터가 없어서 무음으로 재생된다."""
    i = _first_frame(ref)
    if i is None or seconds <= 0:
        return b""
    b1, b2 = ref[i + 1], ref[i + 2]
    ver, br_i, sr_i = (b1 >> 3) & 3, (b2 >> 4) & 15, (b2 >> 2) & 3
    rate = _RATE[ver][sr_i]
    bitrate = _BITRATE[3 if ver == 3 else 2][br_i] * 1000
    samples = 1152 if ver == 3 else 576
    size = (samples // 8) * bitrate // rate
    header = bytes([0xFF, b1 | 1, b2 & ~0x02 & 0xFF, ref[i + 3]])  # CRC 없음, 패딩 없음
    return (header + bytes(size - 4)) * round(seconds * rate / samples)


# ---------------------------------------------------------------- mp3 프레임
_BITRATE = {3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],      # MPEG-1
            2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]}          # MPEG-2 / 2.5
_RATE = {3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000]}


def _is_frame(data, i):
    b1, b2 = data[i + 1], data[i + 2]
    ver, layer, br_i, sr_i = (b1 >> 3) & 3, (b1 >> 1) & 3, (b2 >> 4) & 15, (b2 >> 2) & 3
    return data[i] == 0xFF and (b1 & 0xE0) == 0xE0 and ver != 1 and layer == 1 and br_i not in (0, 15) and sr_i != 3


def _skip_id3(data):
    if data[:3] == b"ID3":  # 앞에 태그가 있으면 건너뜀
        return 10 + ((data[6] & 0x7F) << 21 | (data[7] & 0x7F) << 14 | (data[8] & 0x7F) << 7 | (data[9] & 0x7F))
    return 0


def _first_frame(data):
    i = _skip_id3(data)
    while i + 4 <= len(data):
        if _is_frame(data, i):
            return i
        i += 1
    return None


def mp3_duration(data):
    # mp3는 일정 길이의 프레임이 이어진 구조라, 프레임 수 × 프레임당 시간 = 재생 시간
    i, n, total = _skip_id3(data), len(data), 0.0
    while i + 4 <= n:
        if not _is_frame(data, i):
            i += 1
            continue
        b1, b2 = data[i + 1], data[i + 2]
        ver, br_i, sr_i, pad = (b1 >> 3) & 3, (b2 >> 4) & 15, (b2 >> 2) & 3, (b2 >> 1) & 1
        rate = _RATE[ver][sr_i]
        bitrate = _BITRATE[3 if ver == 3 else 2][br_i] * 1000
        samples = 1152 if ver == 3 else 576
        total += samples / rate
        i += (samples // 8) * bitrate // rate + pad
    return total


# ---------------------------------------------------------------- 핸들러
def lambda_handler(event, context):
    script = event
    y, m, d = script["date"].split("-")

    common = [("opening", script["opening"]["speech"])]
    common_tail = [(s["id"], s["speech"]) for s in script["segments"]]
    common_tail.append(("closing", script["closing"]["speech"]))

    # 지역과 상관없는 파트는 한 번만 합성
    cache = {}
    for key, text in common + common_tail:
        cache[key] = synth(text, pause=key != "closing")
    calls = len(cache)

    audio = {}
    for region, w in script["weather"].items():
        parts = common + [("weather", w["speech"])] + common_tail
        weather_mp3 = synth(w["speech"], pause=True)
        calls += 1

        data, chapters, t = b"", [], 0.0
        for key, _ in parts:
            piece = weather_mp3 if key == "weather" else cache[key]
            chapters.append({"key": key, "start": round(t, 2)})
            t += mp3_duration(piece)
            data += piece

        k = f"audio/{y}/{m}/{d}/briefing-{region}.mp3"
        s3.put_object(Bucket=BUCKET, Key=k, Body=data, ContentType="audio/mpeg")
        audio[region] = {"key": k, "duration": round(t, 1), "chapters": chapters}
        print(f"{region}: {round(t)}초, {len(data) // 1024}KB → s3://{BUCKET}/{k}")

    print(f"Google TTS 파트 {calls}개 합성 ({VOICE_NAME}, {SPEAKING_RATE}배속)")
    return {**script, "audio": audio}