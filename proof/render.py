import sys
import numpy as np
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from mpl_toolkits.mplot3d.art3d import Poly3DCollection
tris = []; cur = []
for line in open(sys.argv[1]):
    s = line.split()
    if s and s[0] == 'vertex':
        cur.append([float(x) for x in s[1:]])
        if len(cur) == 3: tris.append(cur); cur = []
T = np.array(tris)
fig = plt.figure(figsize=(12, 6))
for k, (el, az) in enumerate([(25, -60), (-30, 120)]):
    ax = fig.add_subplot(1, 2, k + 1, projection='3d')
    n = np.cross(T[:,1]-T[:,0], T[:,2]-T[:,0]); ln = np.linalg.norm(n, axis=1, keepdims=True); ln[ln==0]=1; n/=ln
    light = np.array([0.4, -0.5, 0.75]); light /= np.linalg.norm(light)
    sh = 0.35 + 0.65 * np.abs(n @ light)
    pc = Poly3DCollection(T, facecolors=np.c_[sh*0.55, sh*0.7, sh*0.9], edgecolor='none')
    ax.add_collection3d(pc)
    mn, mx = T.reshape(-1,3).min(0), T.reshape(-1,3).max(0); c=(mn+mx)/2; r=(mx-mn).max()/2
    ax.set_xlim(c[0]-r,c[0]+r); ax.set_ylim(c[1]-r,c[1]+r); ax.set_zlim(c[2]-r,c[2]+r)
    ax.view_init(el, az); ax.set_axis_off()
fig.suptitle(f'{len(T)} triangles decoded from DisplayLists stream')
plt.savefig(sys.argv[2], dpi=90, bbox_inches='tight')
