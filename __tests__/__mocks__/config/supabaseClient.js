// Mock Supabase client - storage only (schoolmule does NOT use Supabase Auth)

const mockUpload = jest.fn().mockResolvedValue({ data: { path: 'mock-path' }, error: null });
const mockRemove = jest.fn().mockResolvedValue({ data: {}, error: null });
const mockCreateSignedUrl = jest.fn().mockResolvedValue({ data: { signedUrl: 'https://mock-signed-url.com' }, error: null });
const signedUrlsImpl = (paths) => Promise.resolve({ data: paths.map((p) => ({ path: p, signedUrl: `https://mock-signed-url.com/${p}`, error: null })), error: null });
const mockCreateSignedUrls = jest.fn(signedUrlsImpl);
const signedUploadImpl = (path) => Promise.resolve({ data: { path, token: 'upload-token', signedUrl: `https://mock-upload-url.com/${path}?token=upload-token` }, error: null });
const mockCreateSignedUploadUrl = jest.fn(signedUploadImpl);
const mockDownload = jest.fn().mockResolvedValue({ data: null, error: { message: 'Not configured' } });
const mockCopy = jest.fn().mockResolvedValue({ data: { path: 'mock-copy-path' }, error: null });
const mockGetPublicUrl = jest.fn().mockReturnValue({ data: { publicUrl: 'https://mock-public-url.com' } });
const mockList = jest.fn().mockResolvedValue({ data: [], error: null });

const mockGetBucket = jest.fn(async (id) => ({ data: { id }, error: null }));

const mockBucket = {
  upload: mockUpload,
  remove: mockRemove,
  createSignedUrl: mockCreateSignedUrl,
  createSignedUrls: mockCreateSignedUrls,
  createSignedUploadUrl: mockCreateSignedUploadUrl,
  download: mockDownload,
  copy: mockCopy,
  getPublicUrl: mockGetPublicUrl,
  list: mockList,
};

const supabase = {
  storage: {
    from: jest.fn().mockReturnValue(mockBucket),
    getBucket: mockGetBucket,
  },
  _mockStorage: mockBucket,
  _reset() {
    mockUpload.mockReset().mockResolvedValue({ data: { path: 'mock-path' }, error: null });
    mockRemove.mockReset().mockResolvedValue({ data: {}, error: null });
    mockCreateSignedUrl.mockReset().mockResolvedValue({ data: { signedUrl: 'https://mock-signed-url.com' }, error: null });
    mockCreateSignedUrls.mockReset().mockImplementation(signedUrlsImpl);
    mockCreateSignedUploadUrl.mockReset().mockImplementation(signedUploadImpl);
    mockDownload.mockReset().mockResolvedValue({ data: null, error: { message: 'Not configured' } });
    mockCopy.mockReset().mockResolvedValue({ data: { path: 'mock-copy-path' }, error: null });
    mockGetPublicUrl.mockReset().mockReturnValue({ data: { publicUrl: 'https://mock-public-url.com' } });
    mockList.mockReset().mockResolvedValue({ data: [], error: null });
    mockGetBucket.mockReset().mockImplementation(async (id) => ({ data: { id }, error: null }));
    this.storage.from.mockReturnValue(mockBucket);
  },
};

module.exports = supabase;
