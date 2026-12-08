import sqlite3
import unittest
import numpy as np
from stage_generation import SCHEMA, add_recording, check_counts, vector_blob


def fixture(state='complete', id='a'):
    return dict(track_id=id,library='Radar',state=state,reason=None,source_device_id=1,source_file_id=2,source_size_bytes=3,source_mtime_ns=1789935588360637237)


def windows():
    x=np.zeros((1,5,640),dtype=np.float32)
    x[0,np.arange(5),np.arange(5)]=1
    return dict(audio_l2=x,source_frames=np.array([1000]),sample_rate_hz=np.array([10]),source_channels=np.array([2]),start_frame=np.array([[0,150,450,750,900]]),end_frame=np.array([[100,250,550,850,1000]]),audio_raw_norm=np.ones((1,5),dtype=np.float32)*2,rms_linear=np.array([[.1,.2,.3,.4,.5]],dtype=np.float32))


class StageTest(unittest.TestCase):
    def setUp(self):
        self.db=sqlite3.connect(':memory:');self.db.execute('PRAGMA foreign_keys=ON');self.db.executescript(SCHEMA)
    def tearDown(self): self.db.close()
    def test_exact_roundtrip(self):
        a=windows(); mean=a['audio_l2'][0,1:4].mean(0);mean/=np.linalg.norm(mean)
        add_recording(self.db,fixture(),mean,a,0)
        b,mtime=self.db.execute('SELECT identity_f32le,source_mtime_ns FROM recordings').fetchone()
        self.assertEqual(b,mean.astype('<f4').tobytes());self.assertEqual(mtime,'1789935588360637237')
        for j,s,e,n,r,v in self.db.execute('SELECT ordinal,start_frame,end_frame,raw_norm,rms_linear,vector_f32le FROM windows ORDER BY ordinal'):
            self.assertEqual((s,e,n,r),(int(a['start_frame'][0,j]),int(a['end_frame'][0,j]),float(a['audio_raw_norm'][0,j]),float(a['rms_linear'][0,j])))
            self.assertEqual(v,a['audio_l2'][0,j].astype('<f4').tobytes())
        check_counts(self.db,1,0)
    def test_unavailable(self):
        add_recording(self.db,fixture('unreadable'))
        self.assertEqual(self.db.execute('SELECT identity_f32le FROM recordings').fetchone(),(None,));check_counts(self.db,0,1)
    def test_duplicate_rollback(self):
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db:
                add_recording(self.db,fixture('unreadable'));add_recording(self.db,fixture('unreadable'))
        check_counts(self.db,0,0)
    def test_missing_window(self):
        a=windows();add_recording(self.db,fixture(),a['audio_l2'][0,0],a,0)
        self.db.execute('DELETE FROM windows WHERE ordinal=4')
        with self.assertRaises(ValueError):check_counts(self.db,1,0)
    def test_bad_frame(self):
        a=windows();a['start_frame'][0,4]=899
        with self.assertRaises(ValueError):add_recording(self.db,fixture(),a['audio_l2'][0,0],a,0)
    def test_bad_vector(self):
        for v in (np.zeros(640,dtype=np.float32),np.ones(512,dtype=np.float32),np.full(640,np.nan,dtype=np.float32),np.ones(640,dtype=np.float64)):
            with self.assertRaises(ValueError):vector_blob(v)

if __name__=='__main__':unittest.main()
