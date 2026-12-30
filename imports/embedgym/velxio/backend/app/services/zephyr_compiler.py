"""Zephyr RTOS compilation via `west build`, for Renode-emulated boards.

The request carries a complete Zephyr application (CMakeLists.txt, prj.conf,
optional app.overlay, src/*.c) with relative paths preserved. It is written
into a persistent per-board app dir under VELXIO_BUILD_ROOT and built with
`west build -p auto`, so an unchanged Zephyr tree gives warm rebuilds.

Requires ZEPHYR_BASE and ZEPHYR_SDK_INSTALL_DIR in the environment and `west`
on PATH. west locates its workspace through ZEPHYR_BASE, so the app dir may
live anywhere.
"""
import asyncio
import base64
import logging
import os
import shutil
import subprocess
from pathlib import Path, PurePosixPath
from typing import Optional

from app.services.espidf_compiler import ProgressCallback, _run_with_streaming

logger = logging.getLogger(__name__)

_BUILD_ROOT = Path(os.environ.get('VELXIO_BUILD_ROOT', '/var/lib/velxio-build'))
_FQBN_PREFIX = 'zephyr:'
_WEST_TIMEOUT_S = 600


def _relative_source_path(name: str) -> PurePosixPath:
    path = PurePosixPath(name)
    if (
        not name
        or '\\' in name
        or path.is_absolute()
        or any(part in ('.', '..') for part in path.parts)
    ):
        raise ValueError(f'invalid source file name: {name!r}')
    return path


class ZephyrCompiler:
    def __init__(self):
        self.zephyr_base = os.environ.get('ZEPHYR_BASE', '')
        self.sdk_dir = os.environ.get('ZEPHYR_SDK_INSTALL_DIR', '')
        self.west = shutil.which('west')
        self._board_locks: dict[str, asyncio.Lock] = {}
        if self.available:
            logger.info(f'[zephyr] ZEPHYR_BASE={self.zephyr_base} SDK={self.sdk_dir} west={self.west}')
        else:
            logger.warning(
                '[zephyr] ZEPHYR_BASE / ZEPHYR_SDK_INSTALL_DIR / west not all present '
                '— Zephyr compilation unavailable'
            )

    @property
    def available(self) -> bool:
        return (
            os.path.isdir(self.zephyr_base)
            and os.path.isdir(self.sdk_dir)
            and self.west is not None
        )

    @staticmethod
    def board(board_fqbn: str) -> str:
        if not board_fqbn.startswith(_FQBN_PREFIX):
            raise ValueError(f'not a Zephyr FQBN: {board_fqbn!r}')
        board = board_fqbn[len(_FQBN_PREFIX):]
        if not board:
            raise ValueError(f'Zephyr FQBN has no board: {board_fqbn!r}')
        return board

    # Serialises compiles sharing one persistent board dir (the sync /compile/
    # route has no per-target lock of its own).
    def _board_lock(self, board: str) -> asyncio.Lock:
        lock = self._board_locks.get(board)
        if lock is None:
            lock = asyncio.Lock()
            self._board_locks[board] = lock
        return lock

    async def compile(
        self,
        files: list[dict],
        board_fqbn: str,
        progress_callback: Optional[ProgressCallback] = None,
    ) -> dict:
        """Returns the same dict shape as ESPIDFCompiler.compile():
        success, binary_content (base64 zephyr.elf), binary_type 'elf',
        stdout, stderr, error."""
        if not self.available:
            return {
                'success': False,
                'error': 'Zephyr toolchain not found. Set ZEPHYR_BASE and '
                         'ZEPHYR_SDK_INSTALL_DIR and put west on PATH.',
                'stdout': '',
                'stderr': '',
            }

        board = self.board(board_fqbn)
        logger.info(f'[zephyr] Compiling for {board}: {[f["name"] for f in files]}')

        try:
            paths = {f['name']: _relative_source_path(f['name']) for f in files}
        except ValueError as exc:
            return {'success': False, 'error': str(exc), 'stdout': '', 'stderr': ''}
        if 'CMakeLists.txt' not in paths:
            return {
                'success': False,
                'error': 'Zephyr app is missing CMakeLists.txt',
                'stdout': '',
                'stderr': '',
            }

        async with self._board_lock(board):
            return await self._compile_locked(files, paths, board, progress_callback)

    async def _compile_locked(
        self,
        files: list[dict],
        paths: dict[str, PurePosixPath],
        board: str,
        progress_callback: Optional[ProgressCallback],
    ) -> dict:
        # app/ is rewritten from the request each compile; build/ is kept so
        # `-p auto` only reconfigures when the inputs demand it.
        board_dir = _BUILD_ROOT / 'zephyr' / board.replace('/', '_')
        app_dir = board_dir / 'app'
        build_dir = board_dir / 'build'
        shutil.rmtree(app_dir, ignore_errors=True)
        for f in files:
            target = app_dir / Path(*paths[f['name']].parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(f['content'], encoding='utf-8')

        cmd = [
            self.west, 'build',
            '-b', board,
            '-p', 'auto',
            '-d', str(build_dir),
            str(app_dir),
        ]
        logger.info(f'[zephyr] {" ".join(cmd)}')

        def _run_west():
            return _run_with_streaming(
                cmd,
                cwd=str(board_dir),
                env=os.environ.copy(),
                timeout=_WEST_TIMEOUT_S,
                progress_callback=progress_callback,
            )

        try:
            result = await asyncio.to_thread(_run_west)
        except subprocess.TimeoutExpired:
            return {
                'success': False,
                'error': f'west build timed out ({_WEST_TIMEOUT_S}s)',
                'stdout': '',
                'stderr': '',
            }

        if result.returncode != 0:
            logger.error(f'[zephyr] west build failed:\n{result.stderr}')
            return {
                'success': False,
                'error': 'west build failed',
                'stdout': result.stdout,
                'stderr': result.stderr,
            }

        elf_path = build_dir / 'zephyr' / 'zephyr.elf'
        if not elf_path.is_file():
            return {
                'success': False,
                'error': f'west build succeeded but {elf_path} is missing',
                'stdout': result.stdout,
                'stderr': result.stderr,
            }

        elf_b64 = base64.b64encode(elf_path.read_bytes()).decode('ascii')
        logger.info(f'[zephyr] Compilation successful — {len(elf_b64) // 1024} KB (base64)')
        return {
            'success': True,
            'hex_content': None,
            'binary_content': elf_b64,
            'binary_type': 'elf',
            'stdout': result.stdout,
            'stderr': result.stderr,
        }


zephyr_compiler = ZephyrCompiler()
