"""Generate a local source/change inventory without printing source or secret values."""
from pathlib import Path
import subprocess,re
root=Path(__file__).resolve().parents[1]
files=sorted((root/'src').rglob('*.js'))
rows=['# Local source inventory','', 'Inventory is path/function/import mapping, not proof that every behavior has been verified. See the audit and test reports.','', '| File | Lines | Declared functions/classes |','|---|---:|---|']
for file in files:
 text=file.read_text(encoding='utf-8')
 names=re.findall(r'(?:const|function|class)\s+([A-Za-z_$][\w$]*)\s*(?:=\s*(?:async\s*)?\(|\(|extends)',text)
 rows.append(f'| `{file.relative_to(root).as_posix()}` | {len(text.splitlines())} | '+', '.join(dict.fromkeys(names))+' |')
(root/'SECURITY_SOURCE_INVENTORY.md').write_text('\n'.join(rows)+'\n',encoding='utf-8')
base=['git','-c','safe.directory='+root.as_posix()]
changed=subprocess.check_output(base+['diff','--name-only'],cwd=root,text=True,encoding='utf-8').splitlines()
new=subprocess.check_output(base+['ls-files','--others','--exclude-standard'],cwd=root,text=True,encoding='utf-8').splitlines()
paths=sorted(set(changed+new+['SECURITY_CHANGED_FILES.md']))
(root/'SECURITY_CHANGED_FILES.md').write_text('# Local changed-file manifest\n\nInitial working tree was clean. No changes committed or pushed.\n\n'+'\n'.join('- `'+path+'`' for path in paths)+'\n',encoding='utf-8')
print('Inventoried',len(files),'JavaScript sources;',len(paths),'changed/new files.')
