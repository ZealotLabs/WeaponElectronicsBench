"""The S3 eFuse image decodes, through IDF v4.4's own field positions and
differential formulas (esp_efuse_rtc_calib.c), to a version-1 block whose
calibration point per ADC unit and attenuation is the code the emulated ADC
returns for 850 mV, plus a factory MAC — and nothing else is set."""
from __future__ import annotations

import struct

from app.services.esp32_efuse_image import (
    IMAGE_SIZE, build_esp32s3_efuse_image, emulated_raw,
)

BLOCK1_WORD, BLOCK2_WORD = 6, 12


def read_field(words: list[int], block_word: int, bit: int, width: int) -> int:
    value = 0
    for i in range(width):
        b = block_word * 32 + bit + i
        value |= ((words[b // 32] >> (b % 32)) & 1) << i
    return value


def test_image_size_and_untouched_blocks() -> None:
    image = build_esp32s3_efuse_image()
    assert len(image) == IMAGE_SIZE == 336
    words = list(struct.unpack('<84I', image))
    assert words[:BLOCK1_WORD] == [0] * 6                 # BLOCK0
    assert words[BLOCK1_WORD + 1] >> 16 == 0              # BLOCK1 bits 48-63 (SPI pads)
    assert words[BLOCK1_WORD + 2:BLOCK1_WORD + 5] == [0] * 3  # BLOCK1 words 2-4 (SPI pads, chip ids)
    assert words[BLOCK1_WORD + 5] & ((1 << 26) - 1) == 0  # BLOCK1 bits 160-185 (wafer version)
    assert words[BLOCK2_WORD:BLOCK2_WORD + 4] == [0] * 4  # OPTIONAL_UNIQUE_ID
    assert words[BLOCK2_WORD + 8:] == [0] * (84 - BLOCK2_WORD - 8)  # BLOCK3..10


def test_factory_mac_decodes_through_idf_table() -> None:
    words = list(struct.unpack('<84I', build_esp32s3_efuse_image()))
    # MAC_FACTORY: byte i at BLOCK1 bit 40 - 8 * i
    mac = bytes(read_field(words, BLOCK1_WORD, 40 - 8 * i, 8) for i in range(6))
    assert mac == bytes.fromhex('7cdfa1000001')


def test_calibration_decodes_to_emulated_850mv_codes() -> None:
    words = list(struct.unpack('<84I', build_esp32s3_efuse_image()))
    assert read_field(words, BLOCK2_WORD, 128, 2) == 1      # BLK_VERSION_MAJOR
    assert read_field(words, BLOCK2_WORD, 132, 9) == 0      # TEMP_CALIB
    assert read_field(words, BLOCK2_WORD, 141, 8) == 0      # OCODE

    # esp_efuse_rtc_calib_get_cal_voltage(), verbatim
    d = [read_field(words, BLOCK2_WORD, bit, 8) for bit in (201, 209, 217, 225)]
    d += [read_field(words, BLOCK2_WORD, 233, 8),
          read_field(words, BLOCK2_WORD, 241, 7),
          read_field(words, BLOCK2_WORD, 248, 7),
          read_field(words, BLOCK1_WORD, 186, 6)]
    adc1 = [0] * 4
    adc1[3] = d[3] + 900
    adc1[2] = d[2] + adc1[3] + 800
    adc1[1] = d[1] + adc1[2] + 700
    adc1[0] = d[0] + adc1[1] + 800
    adc2 = [adc1[0] - d[4] + 40, adc1[1] - d[5] + 10,
            adc1[2] - d[6] + 20, adc1[3] - d[7] + 15]

    expected = [emulated_raw(850, atten) for atten in range(4)]
    assert expected == [3740, 2805, 1874, 1054]
    assert adc1 == expected
    assert adc2 == expected


def test_init_codes_are_the_nominal_ones() -> None:
    words = list(struct.unpack('<84I', build_esp32s3_efuse_image()))
    for bit, width in ((149, 8), (157, 6), (163, 6), (169, 6),
                       (175, 8), (183, 6), (189, 6), (195, 6)):
        assert read_field(words, BLOCK2_WORD, bit, width) == 0
