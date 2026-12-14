import * as PELibrary from 'pe-library';
import * as ResEdit from 'resedit';
import fs from 'fs';
const [exe, ico, ver] = process.argv.slice(2);
const data = fs.readFileSync(exe);
const pe = PELibrary.NtExecutable.from(data, { ignoreCert: true });
const res = PELibrary.NtExecutableResource.from(pe);
const icon = ResEdit.Data.IconFile.from(fs.readFileSync(ico));
for (const g of ResEdit.Resource.IconGroupEntry.fromEntries(res.entries))
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, g.id, g.lang, icon.icons.map((i) => i.data));
const vi = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0];
const [a, b, c] = ver.split('.').map(Number);
vi.setFileVersion(a, b, c, 0); vi.setProductVersion(a, b, c, 0);
for (const l of vi.getAllLanguagesForStringValues())
  vi.setStringValues(l, { ProductName: 'FrameForge', FileDescription: 'FrameForge', CompanyName: 'Ilker Yenice', LegalCopyright: 'Ilker Yenice', OriginalFilename: 'FrameForge.exe', InternalName: 'FrameForge', FileVersion: ver, ProductVersion: ver });
vi.outputToResourceEntries(res.entries);
res.outputResource(pe);
fs.writeFileSync(exe, Buffer.from(pe.generate()));
console.log('resources set');
