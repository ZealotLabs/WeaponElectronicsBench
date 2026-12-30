"""ESP32-S3 eFuse image for the QEMU worker.

QEMU's S3 boots with every eFuse zero, so BLK_VERSION_MAJOR reads 0 and IDF
v4.4's esp_adc_cal_characterize() returns ESP_ADC_CAL_VAL_NOT_SUPPORTED with
zeroed coefficients — every reading converts to 0 mV. Silicon leaves the
factory with the calibration block burnt, so a firmware that trusts the API is
right there and wrong only here. This image sets BLK_VERSION_MAJOR = 1 and one
calibration point per ADC unit and attenuation: the code the emulated ADC
returns for IDF's fixed 850 mV reference, so esp_adc_cal_raw_to_voltage()
inverts the emulated transfer (raw = mV * 4095 / 3300 on the 11 dB scale,
rescaled per channel attenuation by hw/xtensa/esp32s3.c). It also sets a
factory MAC: QEMU's WiFi access point addresses the station by it, and an
all-zero MAC is no valid station address. Every other fuse stays zero.

Layout is the fork's ESPEfuseBlocks (include/hw/nvram/esp_efuse.h): BLOCK0 and
BLOCK1 six words each, BLOCK2..BLOCK10 eight words each, 336 bytes read whole
by esp_efuse_reload_from_blk(). Field positions are IDF's
components/efuse/esp32s3/esp_efuse_table.csv; the differential encodings are
esp_efuse_rtc_calib_get_cal_voltage() in esp_efuse_rtc_calib.c.
"""
from __future__ import annotations

import struct
import sys

BLOCK_WORD_OFFSET = {1: 6, 2: 12}
IMAGE_WORDS = 6 + 6 + 8 * 9
IMAGE_SIZE = IMAGE_WORDS * 4

# Full scale in mV per attenuation index, as the QEMU S3 SENS stub rescales
# the host's 11 dB count (esp32s3_sens_fs_mv in hw/xtensa/esp32s3.c).
FULL_SCALE_MV = (930, 1240, 1856, 3300)
# esp_efuse_rtc_calib_get_cal_voltage() reports every point at this voltage.
CAL_VOLTAGE_MV = 850
# MAC_FACTORY: first octet in BLK1 bits 40..47, last in bits 0..7.
FACTORY_MAC = bytes.fromhex('7cdfa1000001')


def emulated_raw(millivolts: int, atten: int) -> int:
    """The 12-bit code the guest reads for a host-driven voltage: the worker's
    set_adc count on the 3300 mV scale, rescaled by QEMU per attenuation."""
    count = int(millivolts * 4095 / 3300)
    return min(4095, count * 3300 // FULL_SCALE_MV[atten])


def calibration_fields() -> list[tuple[str, int, int, int, int]]:
    """(name, block, bit, width, value) for every fuse this image sets."""
    digi = [emulated_raw(CAL_VOLTAGE_MV, atten) for atten in range(4)]

    # Inverse of the chained offsets in esp_efuse_rtc_calib_get_cal_voltage():
    #   adc1_vol[3] = d3 + 900;  adc1_vol[2] = d2 + adc1_vol[3] + 800; ...
    #   adc2_vol[i] = adc1_vol[i] - d[4+i] + {40, 10, 20, 15}[i]
    adc1_diff = [digi[0] - digi[1] - 800,
                 digi[1] - digi[2] - 700,
                 digi[2] - digi[3] - 800,
                 digi[3] - 900]
    adc2_diff = [40, 10, 20, 15]  # adc2 point == adc1 point, so only the offset

    return [
        ('BLK_VERSION_MAJOR',    2, 128, 2, 1),
        ('TEMP_CALIB',           2, 132, 9, 0),
        ('OCODE',                2, 141, 8, 0),
        ('ADC1_INIT_CODE_ATTEN0', 2, 149, 8, 0),
        ('ADC1_INIT_CODE_ATTEN1', 2, 157, 6, 0),
        ('ADC1_INIT_CODE_ATTEN2', 2, 163, 6, 0),
        ('ADC1_INIT_CODE_ATTEN3', 2, 169, 6, 0),
        ('ADC2_INIT_CODE_ATTEN0', 2, 175, 8, 0),
        ('ADC2_INIT_CODE_ATTEN1', 2, 183, 6, 0),
        ('ADC2_INIT_CODE_ATTEN2', 2, 189, 6, 0),
        ('ADC2_INIT_CODE_ATTEN3', 2, 195, 6, 0),
        ('ADC1_CAL_VOL_ATTEN0',  2, 201, 8, adc1_diff[0]),
        ('ADC1_CAL_VOL_ATTEN1',  2, 209, 8, adc1_diff[1]),
        ('ADC1_CAL_VOL_ATTEN2',  2, 217, 8, adc1_diff[2]),
        ('ADC1_CAL_VOL_ATTEN3',  2, 225, 8, adc1_diff[3]),
        ('ADC2_CAL_VOL_ATTEN0',  2, 233, 8, adc2_diff[0]),
        ('ADC2_CAL_VOL_ATTEN1',  2, 241, 7, adc2_diff[1]),
        ('ADC2_CAL_VOL_ATTEN2',  2, 248, 7, adc2_diff[2]),
        ('ADC2_CAL_VOL_ATTEN3',  1, 186, 6, adc2_diff[3]),
    ]


def image_fields() -> list[tuple[str, int, int, int, int]]:
    return calibration_fields() + [
        ('MAC_FACTORY', 1, 0, 48, int.from_bytes(FACTORY_MAC, 'big')),
    ]


def build_esp32s3_efuse_image() -> bytes:
    words = [0] * IMAGE_WORDS
    for name, block, bit, width, value in image_fields():
        if not 0 <= value < (1 << width):
            raise ValueError(f'{name}: {value} does not fit {width} bits')
        base_bit = BLOCK_WORD_OFFSET[block] * 32 + bit
        for i in range(width):
            if (value >> i) & 1:
                words[(base_bit + i) // 32] |= 1 << ((base_bit + i) % 32)
    image = struct.pack(f'<{IMAGE_WORDS}I', *words)
    if len(image) != IMAGE_SIZE:
        raise AssertionError(f'efuse image is {len(image)} bytes, expected {IMAGE_SIZE}')
    return image


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit('usage: esp32_efuse_image.py <out.bin>')
    with open(sys.argv[1], 'wb') as f:
        f.write(build_esp32s3_efuse_image())
    for name, block, bit, width, value in image_fields():
        print(f'{name:<24} BLK{block} bit {bit:>3} width {width}  = {value}')
