# Runs in the minimal no-network bubblewrap namespace. Only PNG/JPEG on stdin.
import sys, io, json, subprocess, resource, re, csv, statistics
from PIL import Image, ImageOps, ImageDraw, ImageFont
import cv2
import numpy as np

TECHNICAL = re.compile(r'DeepAuto|GitHub|localhost|https?://|\b(?:button|cancel|save|settings|error|task|code|src|app|npm|bun|modal|login|submit|dashboard|API|PR)\b|按钮|取消|保存|设置|错误|任务|代码|弹窗|登录|提交|页面|接口|分析|工作区|文件|返回|确认', re.I)

def ocr_pass(raw, psm):
    result = subprocess.run(['/usr/bin/tesseract', 'stdin', 'stdout', '-l', 'eng+chi_sim', '--psm', str(psm), 'tsv'],
        input=raw, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20,
        env={'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8', 'OMP_THREAD_LIMIT': '1'}, check=True)
    if len(result.stdout) > 700_000: raise ValueError()
    words = []
    for row in csv.DictReader(io.StringIO(result.stdout.decode('utf-8', errors='strict')), delimiter='\t'):
        text = row.get('text', '').strip()
        if text:
            confidence = float(row['conf'])
            if confidence < 0: continue
            box = tuple(int(row[key]) for key in ('left', 'top', 'width', 'height'))
            words.append((text, confidence, box))
    return words

def main():
    resource.setrlimit(resource.RLIMIT_AS, (1536 * 1024 * 1024, 1536 * 1024 * 1024))
    resource.setrlimit(resource.RLIMIT_CPU, (55, 55))
    Image.MAX_IMAGE_PIXELS = 20_000_000
    raw = sys.stdin.buffer.read(10 * 1024 * 1024 + 1)
    if not raw or len(raw) > 10 * 1024 * 1024: raise ValueError()
    image = Image.open(io.BytesIO(raw))
    if image.format not in ('PNG', 'JPEG') or getattr(image, 'n_frames', 1) != 1: raise ValueError()
    if image.width * image.height > 20_000_000 or max(image.size) > 12_000: raise ValueError()
    # Camera/location/identity metadata is an unsupported category, not merely stripped.
    if image.getexif(): raise ValueError()
    image.load()
    image = ImageOps.exif_transpose(image).convert('RGB')
    pixels = np.array(image)
    gray = cv2.cvtColor(pixels, cv2.COLOR_RGB2GRAY)
    detector = cv2.CascadeClassifier('/usr/share/opencv4/haarcascades/haarcascade_frontalface_default.xml')
    if detector.empty() or len(detector.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=3, minSize=(20, 20))): raise ValueError()
    clean = io.BytesIO(); image.save(clean, format='PNG', optimize=False)
    normalized = clean.getvalue()
    if len(normalized) > 10 * 1024 * 1024: raise ValueError()
    passes = [ocr_pass(normalized, 6), ocr_pass(normalized, 11)]
    # Empty, low-confidence or non-technical pictures are UNKNOWN and refused.
    # OCR is a conservative gate for technical screenshots, not general media DLP.
    if any(len(words) < 5 or min(conf for text, conf, _ in words if any(c.isalnum() for c in text)) < 80 or
        statistics.mean(conf for _, conf, _ in words) < 92 for words in passes): raise ValueError()
    text = '\n'.join(' '.join(word for word, _, _ in words) for words in passes)
    if len(text.encode()) > 100_000 or len(TECHNICAL.findall(text)) < 3: raise ValueError()
    # NEVER return original pixels, including unrecognized regions. Reconstruct
    # only the checked OCR text/coordinates. Images with unknown areas are a
    # partial text-layout view, not a claim of full screenshot inspection.
    view = Image.new('RGB', image.size, 'white')
    draw = ImageDraw.Draw(view)
    for word, confidence, (left, top, width, height) in passes[0]:
        if width < 1 or height < 1 or left < 0 or top < 0 or left + width > image.width or top + height > image.height: raise ValueError()
        font = ImageFont.truetype('/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', max(8, min(height, 72)))
        draw.rectangle((left, top, left + width, top + height), outline='#888888')
        draw.text((left, top), word, font=font, fill='black', embedded_color=False)
    prepared = io.BytesIO(); view.save(prepared, format='PNG')
    normalized = prepared.getvalue()
    if len(normalized) > 10 * 1024 * 1024: raise ValueError()
    header = json.dumps({'width': image.width, 'height': image.height, 'text': text,
        'classification': 'approved-text-layout', 'inspection': 'confident-local-ocr-layout-v1'}).encode()
    sys.stdout.buffer.write(str(len(header)).encode() + b'\n' + header + normalized)

try:
    main()
except Exception:
    sys.exit(1)
