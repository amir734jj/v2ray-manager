import lodash from 'lodash';

export default function Table({ headings, children, className = '' }) {
  return (
    <div class="table-responsive mw-100">
      <table class={`table table-striped table-hover align-middle mb-0 ${className}`}>
        <thead>
          <tr>
            {lodash.map(headings, (heading) => (
              <th scope="col" key={heading}>
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
