package session

const OutputLimit = 1 << 20

type outputRing struct {
	data []byte
	end  int
	size int
}

func newOutputRing() outputRing {
	return outputRing{data: make([]byte, OutputLimit)}
}

func (r *outputRing) write(data []byte) {
	capacity := len(r.data)
	if len(data) > capacity {
		data = data[len(data)-capacity:]
	}
	first := copy(r.data[r.end:], data)
	copy(r.data, data[first:])
	r.end = (r.end + len(data)) % capacity
	r.size = min(r.size+len(data), capacity)
}

func (r *outputRing) snapshot() []byte {
	data := make([]byte, r.size)
	start := (len(r.data) + r.end - r.size) % len(r.data)
	first := copy(data, r.data[start:])
	copy(data[first:], r.data)
	return data
}
