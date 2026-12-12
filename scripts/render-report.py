"""Bounded JSON stdin to PDF stdout. No URL fetching, file input or user templates."""
import io, json, sys
from xml.sax.saxutils import escape
from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, LongTable, TableStyle, PageBreak, CondPageBreak
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.lib import colors
from reportlab.lib.enums import TA_LEFT

data=json.loads(sys.stdin.buffer.read(1048577))
styles=getSampleStyleSheet()
styles.add(ParagraphStyle(name='Cell',fontName='Helvetica',fontSize=8,leading=11,alignment=TA_LEFT,wordWrap='CJK'))
styles['Heading1'].textColor=colors.HexColor('#193354')
styles['Heading2'].textColor=colors.HexColor('#245dcc')
story=[]
def text(v):
    # Built-in PDF fonts cover Latin-1; explicitly escape unsupported glyphs instead of blank boxes.
    return str(v if v is not None else 'Unavailable').encode('latin-1','backslashreplace').decode('latin-1')
def para(v,style='BodyText'): return Paragraph(escape(text(v)[:1500]).replace('\n','<br/>'),styles[style])
def heading(v): story.extend([CondPageBreak(100),para(v,'Heading2')])
def table(headers,rows,widths=None):
    cells=[[para(v,'Cell') for v in row] for row in [headers]+rows]
    t=LongTable(cells,colWidths=widths,repeatRows=1,hAlign='LEFT')
    t.setStyle(TableStyle([('BACKGROUND',(0,0),(-1,0),colors.HexColor('#eaf0f9')),('VALIGN',(0,0),(-1,-1),'TOP'),('LINEBELOW',(0,0),(-1,-1),.3,colors.HexColor('#dce3ed')),('LEFTPADDING',(0,0),(-1,-1),7),('RIGHTPADDING',(0,0),(-1,-1),7),('TOPPADDING',(0,0),(-1,-1),4),('BOTTOMPADDING',(0,0),(-1,-1),4)]))
    story.extend([t,Spacer(1,12)])
def metric(m):
    if m['value'] is None:return 'Unavailable: '+m['reason']
    v=m['value'];v=round(v,2) if isinstance(v,float) else v
    return str(v)+((' | n='+str(m['samples'])) if 'samples' in m else '')
def flatten(v,prefix=''):
    out=[]
    for key,value in v.items():
        label=prefix+'.'+key if prefix else key
        if isinstance(value,dict):out.extend(flatten(value,label))
        else:out.append([label,json.dumps(value,ensure_ascii=True)])
    return out
story.extend([para('SEATLAB / ENGINEERING REPORT','Title'),para('Run comparison' if len(data['runs'])>1 else 'Simulation run report','Heading1'),para('Generated '+data['generated_at'])])
for warning in data['warnings']:story.append(para(warning))
heading('Comparison overview')
table(['Run','Scenario','Execution','Verification'],[[r['run_id'],r['scenario_name'],r['status'],r['metrics']['verdict']['value']] for r in data['runs']],[135,155,95,125])
table(['Metric / units']+['Run '+str(i+1) for i in range(len(data['runs']))],[[d['label']+' ('+d['unit']+')']+[metric(r['metrics'][d['key']]) for r in data['runs']] for d in data['definitions']],[165]+[345/len(data['runs'])]*len(data['runs']))
heading('Configuration differences')
if data['configuration_differences']:
    table(['Setting']+['Run '+str(i+1) for i in range(len(data['runs']))],[[d['key']]+[json.dumps(v,ensure_ascii=True) for v in d['values']] for d in data['configuration_differences']],[165]+[345/len(data['runs'])]*len(data['runs']))
else:story.append(para('No differences in recorded scenario configuration.'))
for i,r in enumerate(data['runs']):
    story.extend([PageBreak(),para('Run '+str(i+1)+' / '+r['scenario_name'],'Heading1'),para(r['run_id']),para('Snapshot: '+r['snapshot_at']+' | Verification: '+str(r['verification_id']))])
    heading('Scenario configuration');table(['Setting','Recorded value'],flatten(r['configuration']),[245,265])
    heading('Failure analysis');table(['Category','Count'],list(r['failure_categories'].items()),[350,160])
    heading('Correctness verification');table(['Check','Status','Explanation'],[[c['name'],c['status'],c['explanation']] for c in r['checks']],[175,55,280])
    for c in r['checks']:
        if c['status']!='PASS':
            story.append(para(c['check_id']+' | '+json.dumps({'ids':c['relevant_ids'],'evidence':c['evidence']},ensure_ascii=True),'Cell'))
    heading('Important event timeline')
    story.append(para('Latest '+str(min(20,len(r['timeline'])))+' of '+str(r['timeline_total'])+' important records. JSON/HTML include up to 100.'))
    table(['Timestamp','Event','Entity'],[[e['occurred_at'],e['type'],e['entity_type']+' '+str(e['entity_id'])] for e in r['timeline'][-20:]],[135,205,170])
    heading('Limitations and missing data')
    for limitation in r['limitations']:story.append(para(limitation))
story.append(para('PDF fields are capped at 1500 characters. Text outside Latin-1 is shown as explicit Unicode escapes. JSON/HTML preserve Unicode and longer fields.'))
def footer(canvas,doc):
    canvas.setFont('Helvetica',8);canvas.setFillColor(colors.HexColor('#526174'))
    canvas.drawString(42,24,'SeatLab | persisted evidence | no causal inference')
    canvas.drawRightString(553,24,'Page '+str(doc.page))
output=io.BytesIO()
SimpleDocTemplate(output,pagesize=(595,842),rightMargin=42,leftMargin=42,topMargin=38,bottomMargin=42,title='SeatLab simulation report',author='SeatLab').build(story,onFirstPage=footer,onLaterPages=footer)
sys.stdout.buffer.write(output.getvalue())
