"""Build a small SOLIDWORKS assembly with ordinary face mates, to learn how mates are stored.

MT-000 Mate test.SLDASM
  MT-001 Base    fixed block 100 x 10 x 60, 10 mm hole at x = -30
  MT-002 Pin     10 mm shaft in the hole, 16 mm head: Concentric + Coincident -> turns in the hole
  MT-003 Lid     plate with a 16 mm hole on the pin head: Concentric + Coincident -> hinge
  MT-004 Slider  block on the base top against the back face: 2 Coincident + limit Distance 0..50 -> slides along X

Run with the system Python (pywin32). Uses the Vision CNC helpers in vcnc/solidworks/sw.py.
"""
import os
import sys

sys.path.insert(0, r"G:\My Drive\Claude\Vision_CNC\vcnc\solidworks")
import sw as S  # noqa: E402

OUT = os.path.dirname(os.path.abspath(__file__))
C, M, T = S.C, S.M, S.typed


def faces_of(doc):
    part = T(doc.m, "IPartDoc")
    out = []
    for b in part.GetBodies2(C.swSolidBody, True) or []:
        for f in T(b, "IBody2").GetFaces() or []:
            out.append(T(f, "IFace2"))
    return out


def name_face(doc, name, test):
    """Give the one face that matches test(kind, params, normal) a name, for selection in the assembly."""
    part = T(doc.m, "IPartDoc")
    hits = []
    for f in faces_of(doc):
        s = T(f.GetSurface(), "ISurface")
        if s.IsPlane():
            kind, params = "plane", list(s.PlaneParams)
        elif s.IsCylinder():
            kind, params = "cyl", list(s.CylinderParams)
        else:
            continue
        if test(kind, params, list(f.Normal)):
            hits.append(f)
    if len(hits) != 1:
        raise RuntimeError(f"{doc.title}: {len(hits)} faces match {name}")
    part.SetEntityName(hits[0], name)


def plane_at(axis, value, sign):
    """Planar face whose normal points along +-axis and lies at axis = value (mm)."""
    def t(kind, p, n):
        return kind == "plane" and abs(n[axis] - sign) < 1e-6 and abs(p[3 + axis] - value * M) < 1e-7
    return t


def cyl_r(r):
    return lambda kind, p, n: kind == "cyl" and abs(p[6] - r * M) < 1e-7


def part(sw, path, build, faces, props):
    d = S.new_part(sw)
    build(d)
    for name, test in faces.items():
        name_face(d, name, test)
    d.props(**props)
    d.rebuild()
    d.save(path)
    d.close()
    return path


def base(d):
    with d.sketch("top", name="Base sketch") as sk:
        sk.rect(-50, -30, 50, 30)
    d.extrude("Base sketch", 10, name="Block")
    with d.sketch("top", name="Hole sketch") as sk:
        sk.circle(-30, 0, 5)
    d.extrude("Hole sketch", 0, cut=True, through=True, name="Pin hole")
    d.color((0.55, 0.6, 0.66))


def pin(d):
    with d.sketch("top", name="Head sketch") as sk:
        sk.circle(0, 0, 8)
    d.extrude("Head sketch", 3, name="Head")
    with d.sketch("top", name="Shaft sketch") as sk:
        sk.circle(0, 0, 5)
    d.extrude("Shaft sketch", 20, flip=True, name="Shaft")
    d.color((0.85, 0.65, 0.2))


def lid(d):
    with d.sketch("top", name="Lid sketch") as sk:
        sk.rect(-12, -12, 50, 12)
        sk.circle(0, 0, 8)
    d.extrude("Lid sketch", 4, name="Plate")
    d.color((0.25, 0.5, 0.85))


def slider(d):
    with d.sketch("top", name="Slider sketch") as sk:
        sk.rect(-10, -10, 10, 10)
    d.extrude("Slider sketch", 10, name="Block")
    d.color((0.8, 0.3, 0.3))


def select(asm, comp, face, append):
    # named face in the part document, then the same face in the assembly's context
    pd = T(comp.GetModelDoc2(), "IPartDoc")
    f = pd.GetEntityByName(face, C.swSelFACES) if pd is not None else None
    e = comp.GetCorrespondingEntity(f) if f is not None else None
    if e is None:
        raise RuntimeError(f"no face {face} on {comp.Name2}")
    if not T(e, "IEntity").Select4(append, S.NOTHING):
        raise RuntimeError(f"could not select {face} on {comp.Name2}")


def mate(asm, a, fa, b, fb, kind, dist=0.0, limits=None, angle=0.0, alimits=None):
    asm.clear()
    select(asm, a, fa, False)
    select(asm, b, fb, True)
    hi, lo = ((limits[1] * M, limits[0] * M) if limits else (0, 0))
    ahi, alo = ((alimits[1] * S.DEG, alimits[0] * S.DEG) if alimits else (0, 0))
    mtype = C.swMateANGLE if kind == "angle" else getattr(C, S.MATES[kind])
    m, outs = S.split(asm.a.AddMate5(mtype, C.swMateAlignCLOSEST, False, dist * M, hi, lo,
                                     1, 1, angle * S.DEG, ahi, alo, False, False, 0, 0))
    if m is None or (outs and outs[0] not in (0, 1)):
        raise RuntimeError(f"{kind} {a.Name2}.{fa} / {b.Name2}.{fb} failed ({outs})")
    asm.clear()


def close_previous(sw):
    """Close this script's own saved files so they can be rebuilt (never touches other open documents)."""
    for d in list(sw.GetDocuments() or []):
        m = T(d, "IModelDoc2")
        path = m.GetPathName() or ""
        if path and os.path.dirname(path).lower() == OUT.lower():
            sw.CloseDoc(m.GetTitle())


def main():
    sw = S.app()
    close_previous(sw)
    p = {}
    p["base"] = part(sw, os.path.join(OUT, "MT-001 Base.SLDPRT"), base, {
        "base_top": plane_at(1, 10, 1), "base_back": plane_at(2, -30, -1), "base_front": plane_at(2, 30, 1),
        "base_right": plane_at(0, 50, 1), "base_hole": cyl_r(5)}, {"PartNo": "MT-001", "Description": "Base, fixed"})
    p["pin"] = part(sw, os.path.join(OUT, "MT-002 Pin.SLDPRT"), pin, {
        "pin_shaft": cyl_r(5), "pin_head": cyl_r(8), "pin_under": plane_at(1, 0, -1)},
        {"PartNo": "MT-002", "Description": "Pin, turns in the base hole"})
    p["lid"] = part(sw, os.path.join(OUT, "MT-003 Lid.SLDPRT"), lid, {
        "lid_hole": cyl_r(8), "lid_bottom": plane_at(1, 0, -1), "lid_side": plane_at(2, 12, 1)},
        {"PartNo": "MT-003", "Description": "Lid, hinged on the pin head"})
    p["slider"] = part(sw, os.path.join(OUT, "MT-004 Slider.SLDPRT"), slider, {
        "sl_bottom": plane_at(1, 0, -1), "sl_back": plane_at(2, -10, -1), "sl_front": plane_at(2, 10, 1),
        "sl_right": plane_at(0, 10, 1)},
        {"PartNo": "MT-004", "Description": "Slider, 0 to 50 mm along the base"})

    asm = S.new_assembly(sw)
    cb = S.add_component(asm, p["base"], (0, 0, 0))
    asm.clear()
    cb.Select4(False, S.NOTHING, False)
    asm.a.FixComponent()
    asm.clear()
    cp = S.add_component(asm, p["pin"], (-30, 40, 0))
    cl = S.add_component(asm, p["lid"], (-30, 70, 20))
    cs = S.add_component(asm, p["slider"], (20, 40, -40))

    mate(asm, cp, "pin_shaft", cb, "base_hole", "concentric")
    mate(asm, cp, "pin_under", cb, "base_top", "coincident")
    mate(asm, cl, "lid_hole", cp, "pin_head", "concentric")
    mate(asm, cl, "lid_bottom", cb, "base_top", "coincident")
    mate(asm, cs, "sl_bottom", cb, "base_top", "coincident")
    mate(asm, cs, "sl_back", cb, "base_back", "coincident")
    mate(asm, cs, "sl_right", cb, "base_right", "distance", dist=20, limits=(0, 50))
    # a second slider on the front edge, different limits, and a hinge angle limit, to tell the stored numbers apart
    c2 = S.add_component(asm, p["slider"], (-10, 40, 40))
    mate(asm, c2, "sl_bottom", cb, "base_top", "coincident")
    mate(asm, c2, "sl_front", cb, "base_front", "coincident")
    mate(asm, c2, "sl_right", cb, "base_right", "distance", dist=12, limits=(5, 45))
    mate(asm, cl, "lid_side", cb, "base_front", "angle", angle=30, alimits=(0, 90))
    asm.rebuild()
    path = asm.save(os.path.join(OUT, "MT-000 Mate test.SLDASM"))
    print("saved", path)
    for n in ("MT-000 Mate test.SLDASM",):
        try:
            sw.CloseDoc(n)
        except Exception:
            pass


if __name__ == "__main__":
    main()
