import {afterEach,describe,expect,it,vi} from 'vitest';
import {imageExportName,imageExportBlob,imageExportFormats,imageExportMimeType,isSvgImage} from '../src/lib/image-export';

afterEach(()=>vi.unstubAllGlobals());
describe('image export',()=>{
  it('keeps format and filename consistent and detects local SVG previews',()=>{
    expect(imageExportName('/folder/流程.svg','jpeg')).toBe('流程.jpg');
    expect(imageExportName('流程.png','webp')).toBe('流程.webp');
    expect(imageExportName('Mermaid 图表','original','image/svg+xml')).toBe('Mermaid 图表.svg');
    expect(imageExportName('asset.dat','original')).toBe('asset.dat');
    expect(imageExportName('流程.svg','drawio')).toBe('流程.drawio');
    expect(isSvgImage({name:'图表',src:'/api/files/preview?path=/project/flow.svg&project_id=p'})).toBe(true);
    expect(isSvgImage({name:'photo.png',src:'/photo.png'})).toBe(false);
    expect(imageExportMimeType({name:'photo.jpeg',src:'/api/files/preview'},'original')).toBe('image/jpeg');
    expect(imageExportMimeType({name:'photo.png',src:'/photo.png'},'webp')).toBe('image/webp');
  });
  it('offers one native format per editor and avoids duplicate Mermaid image formats',()=>{
    const raster={name:'photo.png',src:'/photo.png'};
    const svg={name:'flow.svg',src:'/flow.svg'};
    const formats=(image:Parameters<typeof imageExportFormats>[0])=>imageExportFormats(image).map(format=>format.value);
    expect(formats(raster)).toEqual(['png','jpeg','webp','svg','pdf','drawio','original']);
    expect(formats(svg)).toEqual(['png','jpeg','webp','svg','pdf','drawio','original']);
    expect(formats({...svg,mermaidSource:'%% example\nsequenceDiagram\nA->>B: test'})).toEqual(['png','svg','pdf','drawio','vsdx','excalidraw','fodg','mmd']);
    expect(imageExportFormats(raster).map(f=>f.label)).toEqual(expect.arrayContaining(['SVG（嵌入位图）','draw.io（整图）']));
    expect(formats({...svg,mermaidSource:'pie\n"A": 1'})).not.toContain('excalidraw');
  });
  it('preserves original bytes, keeps embedded exports cancellable and reports fetch failures',async()=>{
    const original=new Blob(['original pixels'],{type:'image/png'});
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue({ok:true,blob:async()=>original}));
    const image={name:'photo.png',src:'/photo.png'};
    expect(await imageExportBlob(image,'original')).toBe(original);
    expect(await imageExportBlob(image,'png')).toBe(original);
    const signal = AbortSignal.abort();
    await expect(imageExportBlob(image,'svg',{signal})).rejects.toMatchObject({name:'AbortError'});
    await expect(imageExportBlob(image,'drawio',{signal})).rejects.toMatchObject({name:'AbortError'});
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue({ok:false}));
    await expect(imageExportBlob(image,'original')).rejects.toThrow('图片读取失败');
  });
});
