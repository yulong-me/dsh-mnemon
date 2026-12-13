"""Build offline macOS archives from the matching main and Runtime bundles."""
import hashlib
import json
import shutil
import subprocess
import tempfile
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / 'distribution' / 'macos'
OUT = ROOT / 'dist-confirmation'
PREFIX = 'dsh-mnemon-confirm.2'
RUNTIME = 'dsh-mnemon-source-runtime'


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def archive(folder, label):
    target = OUT / (PREFIX + '-' + label + '.zip')
    with ZipFile(target, 'w', compression=ZIP_DEFLATED, compresslevel=9) as out:
        for item in sorted(folder.rglob('*')):
            relative = item.relative_to(folder)
            if item.is_symlink() or any(piece.startswith('.') for piece in relative.parts):
                raise ValueError('Unexpected hidden file or symlink: ' + str(relative))
            if item.is_dir():
                continue
            if label == 'rollback' and relative.parts[0] in ('payload', '安装.command'):
                continue
            info = ZipInfo(target.stem + '/' + relative.as_posix(), (2026, 12, 13, 0, 0, 0))
            info.create_system = 3
            info.external_attr = (0o100755 if item.suffix == '.command' else 0o100644) << 16
            out.writestr(info, item.read_bytes(), compress_type=ZIP_DEFLATED, compresslevel=9)
    with ZipFile(target) as check:
        if check.testzip() is not None:
            raise ValueError('ZIP integrity check failed')
    return target


def main():
    OUT.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        stage = Path(tmp)
        for name in ('install.mjs', '安装.command', '回退.command', '使用说明.txt'):
            shutil.copyfile(SCRIPTS / name, stage / name)
        for name in ('LICENSE', 'THIRD_PARTY_NOTICES.md'):
            shutil.copyfile(ROOT / name, stage / name)
        for name, package in [('dsh-mnemon', ROOT), (RUNTIME, ROOT / 'plugins' / RUNTIME)]:
            source = package / 'lib'
            for p in source.rglob('*'):
                if p.is_symlink() or (p.is_file() and p.suffix not in ('.js', '.ts')):
                    raise ValueError('Unexpected build output: ' + str(p))
            shutil.copytree(source, stage / 'payload' / name / 'lib')
        subprocess.run(['node', 'install.mjs', 'prepare'], cwd=stage, check=True)
        if json.loads((stage / 'manifest.json').read_text()) != json.loads((SCRIPTS / 'manifest.json').read_text()):
            print('Local build hashes differ from the published version. Review before distributing.')
        archives = [archive(stage, label) for label in ('macos', 'rollback')]
    checks = ''.join(digest(p) + '  ' + p.name + '\n' for p in archives)
    (OUT / 'SHA256SUMS.txt').write_text(checks, encoding='ascii')
    print(checks, end='')


if __name__ == '__main__':
    main()
